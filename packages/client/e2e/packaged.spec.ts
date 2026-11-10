/**
 * The **installed** application, driven through its own window.
 *
 * Every other gate in this repo runs the bundle in Chromium behind an HTTP server. That covers a
 * great deal and misses the entire packaging layer, which is where a whole class of defect lives and
 * *only* lives: the assets are embedded in the executable and served over Tauri's custom protocol,
 * not from disk; the Content-Security-Policy arrives as a response header carrying Tauri's own
 * nonces rather than as the meta tag a static server would send; the `cadre` binary is a
 * `bundle.externalBin` sidecar beside the executable rather than a path walked up to from `target/`;
 * and `resource_dir()` is canonicalised, which on Windows means verbatim. `csp.spec.ts` says as much
 * in its own words - "a real Tauri window is the only way to prove it".
 *
 * It was worth writing. The first run found that the installed app could not run its engine at all:
 * `resource_dir()` handed back `\\?\C:\Users\…\Gear Cadre`, Node parsed `\\?\C:` as a UNC host and
 * share, and every `cadre_exec` died with `EISDIR: illegal operation on a directory, lstat 'C:'`
 * before the engine evaluated a byte. Nothing else could have caught it: a dev build never calls
 * `resource_dir()`. `paths::without_verbatim_prefix` is the fix and `paths.rs` unit-tests the
 * rewrite; this file is what proves the whole chain works in the artifact a user installs. The
 * engine that found it has since been deleted, and the same rewrite now guards the sidecar that
 * replaced it.
 *
 * ### How it drives a Tauri window
 *
 * WebView2 honours `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`, so the app is launched with
 * `--remote-debugging-port` and Playwright attaches over CDP - the same protocol it speaks to
 * Chromium, against the actual Edge WebView2 that ships the window. No `tauri-driver`, no WebDriver,
 * no second harness to keep in step with `playwright.config.ts`.
 *
 * **That variable needs a current runtime.** Measured: 151.0.4129.78 appends it to the arguments wry
 * already sets, so the endpoint comes up; 150.0.4078.105 ignores it entirely - the webview runs, with
 * wry's defaults and no debugging port, and this suite times out waiting for something that will
 * never listen. It is a limitation of the *harness*, not of the app, which runs fine on either. The
 * failure message below names the runtime version for exactly this reason, and CI updates the
 * runtime before running this (`.github/workflows/installer.yml`).
 *
 * ### What it cannot say
 *
 * **Windows only.** WebView2 is the Windows webview; macOS (WKWebView) and Linux (WebKitGTK) enforce
 * the same policy through different engines and neither exposes a CDP endpoint, so nothing here is
 * evidence about them. That limitation is the same one `csp.spec.ts` already records, one layer
 * further out.
 */
import { test, expect, chromium, type Browser, type Page } from "@playwright/test";
import { openAssetStudio } from "./_plugin-menu.js";
import { gotoScenario } from "./_ready";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TransportServer, type ReplyContext, type SessionHost } from "@cadre/transport";
import type {
  ClientCommandMsg,
  DaemonEventMsg,
  ProjectInfo,
  SessionSummary,
} from "@cadre/protocol";
import { minutesAgo } from "../src/scenarios/seed.js";
import { ASSET_STUDIO_FIXTURE_PROJECT_NAME } from "../src/scenarios/assetStudioFixtureConstants.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const TAURI_CONF = resolve(here, "..", "src-tauri", "tauri.conf.json");
const CONF = JSON.parse(readFileSync(TAURI_CONF, "utf8"));
/** The policy as configured. Tauri serves it with extra `script-src` sources of its own (below). */
const CONFIGURED_CSP: string = CONF.app.security.csp;
const PRODUCT_NAME: string = CONF.productName;

/**
 * Where the NSIS installer puts the app in its default (`currentUser`) mode. `CADRE_PACKAGED_APP`
 * overrides it, which is what CI and an MSI-installed or relocated app use.
 */
function installedApp(): string {
  const override = process.env.CADRE_PACKAGED_APP;
  if (override) return override;
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) throw new Error("no LOCALAPPDATA: set CADRE_PACKAGED_APP to the installed exe");
  return join(localAppData, PRODUCT_NAME, "cadre-desktop.exe");
}

/**
 * A port nothing listens on, from below every ephemeral range - the same allocator as the Rust
 * tests' `cadre-test-ports` crate. Not a released `listen(0)`: that is an ephemeral port, which any
 * outgoing connection may be given before WebView2 binds it (#1546). Probed by binding, which is
 * safe here: this suite runs only on Windows, where sockets are created non-inheritable.
 */
async function freePort(): Promise<number> {
  const start = 20_000;
  const span = 12_000;
  const offset = Math.floor(Math.random() * span);
  for (let tried = 0; tried < span; tried += 1) {
    const port = start + ((offset + tried) % span);
    const free = await new Promise<boolean>((done) => {
      const probe = createServer();
      probe.once("error", () => done(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
    });
    if (free) return port;
  }
  throw new Error(`every port in ${start}..${start + span} is taken`);
}

/**
 * The app is up when its webview answers CDP. Nothing else about the window is observable yet.
 *
 * Each probe carries its own abort signal: a socket that connects and then never answers would
 * otherwise park inside one `await` until Playwright's hook timeout, turning "the app hung" into an
 * unexplained 3-minute stall, and leaving the request outstanding afterwards.
 *
 * `diagnose` supplies everything known about the process when the deadline passes. Without it the
 * only evidence is "fetch failed", which cannot distinguish an app that crashed on startup from one
 * that is running happily and ignoring the debugging flag - and on a CI runner there is no window to
 * look at.
 */
async function waitForDevtools(
  port: number,
  deadlineMs: number,
  diagnose: () => string,
): Promise<void> {
  const until = Date.now() + deadlineMs;
  let last = "";
  while (Date.now() < until) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = String(error);
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(
    `the packaged app never opened a devtools endpoint on ${port} (${last})\n${diagnose()}`,
  );
}

/** The installed Evergreen WebView2 runtime's version, or why it could not be read. */
function webview2Version(): string {
  const key =
    "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
  const probe = spawnSync(
    "reg",
    ["query", `HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\${key}`, "/v", "pv"],
    { encoding: "utf8" },
  );
  const found = /pv\s+REG_SZ\s+(\S+)/.exec(probe.stdout ?? "");
  return found ? found[1]! : "not found in HKLM (no Evergreen runtime installed?)";
}

/**
 * Which Windows session this process is in. Session 0 is the service session, which has no
 * interactive desktop - a window cannot be shown there, and a webview may refuse to start at all.
 */
function processSession(): string {
  const probe = spawnSync(
    "powershell",
    ["-NoProfile", "-Command", "(Get-Process -Id $PID).SessionId"],
    { encoding: "utf8" },
  );
  return (probe.stdout ?? "").trim() || "unknown";
}

/**
 * The webview's own processes, with their command lines.
 *
 * This is the datum that separates the two ways "no devtools endpoint" can happen: **no**
 * `msedgewebview2.exe` means the browser process never started (an environment problem), while one
 * whose command line lacks `--remote-debugging-port` means it started and
 * `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` was not honoured (a harness problem). Filtered by `Name`
 * rather than by command line alone, so this reports webviews rather than the query that looks for
 * them.
 */
function webviewProcesses(): string {
  const probe = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | " +
        "Select-Object -ExpandProperty CommandLine",
    ],
    { encoding: "utf8" },
  );
  const lines = (probe.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "none running - the webview's browser process never started";
  return [
    `${lines.length} running; --remote-debugging-port present in ${
      lines.filter((line) => line.includes("--remote-debugging-port")).length
    }`,
    ...lines.map((line) => `      ${line.slice(0, 400)}`),
  ].join("\n");
}

/**
 * The window's own page, once WebView2 has created it.
 *
 * `/json/version` answering means the *browser* endpoint is up, which happens before the page target
 * exists — so taking `contexts()[0].pages()[0]` straight after it is a race that reads `undefined`.
 */
async function waitForAppPage(browser: Browser, deadlineMs: number): Promise<Page> {
  const until = Date.now() + deadlineMs;
  while (Date.now() < until) {
    const page = browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((candidate) => candidate.url().startsWith("http://tauri.localhost"));
    if (page) return page;
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error("the packaged app opened a devtools endpoint but never a tauri:// page");
}

// ---------------------------------------------------------------------------
// The daemon behind the window
// ---------------------------------------------------------------------------

/**
 * **When this session last moved, relative to the run — never a date written in the source.**
 *
 * Same trap as `app-boot.spec.ts` and `session-mode-badge-layer.spec.ts`, and this file is the one
 * where it would have been hardest to notice: the sidebar's default horizon is the last seven days
 * (`DEFAULT_MACHINE_SESSION_VIEW`), so the literal `2026-08-13` here had *already* expired — but
 * this spec is excluded from the default suite (it needs an installed application), so nothing had
 * yet run it to find out.
 */
const STARTED_AT = minutesAgo(120);
const MODIFIED_AT = minutesAgo(90);

const SESSION: SessionSummary = {
  sessionId: "packaged-session",
  machineId: "local",
  vendor: "claude",
  cwd: "C:/work/cadre",
  name: "Ship an installer",
  projectId: "project-packaged",
  status: "running",
  startedAt: STARTED_AT,
  modifiedAt: MODIFIED_AT,
  lastSeq: 1,
  state: "alive",
};

const PROJECT: ProjectInfo = {
  projectId: "project-packaged",
  machineId: "local",
  name: "cadre",
  path: "C:/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: {
      isolation: "worktree",
      branches: true,
      aheadBehind: true,
      merge: true,
      fileStatus: true,
      stage: false,
      needsConnection: false,
    },
  },
  health: "ok",
};

const TRANSCRIPT_LINE = "The installer is real and it opens.";

/**
 * Deliberately smaller than `app-boot.spec.ts`'s stub, and deliberately its own.
 *
 * That file drives the transcript, the PTY channel, the view switch and keystroke routing; this one
 * asks a single question - does the *packaged* artifact reach a daemon and open a session - and a
 * shared fixture would drag the terminal half of the protocol into a spec that has no opinion about
 * it. One session, one project, one line of transcript.
 */
function stubDaemonHost(): SessionHost {
  return {
    handle(command: ClientCommandMsg, ctx: ReplyContext) {
      if (command.type === "session.list") {
        ctx.reply({ type: "session.list.result", sessions: [SESSION] });
        return;
      }
      if (command.type === "project.list") {
        ctx.reply({ type: "project.list.result", projects: [PROJECT] });
        return;
      }
      if (command.type === "session.attach") {
        ctx.reply({
          type: "session.event",
          sessionId: command.sessionId,
          seq: 1,
          ts: MODIFIED_AT,
          event: { kind: "assistant_text", data: { text: TRANSCRIPT_LINE } },
        } satisfies DaemonEventMsg);
      }
    },
    onEvent() {
      return () => {};
    },
  };
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

declare global {
  interface Window {
    /**
     * Already-formatted `directive <- blocked` lines, not the objects `csp.spec.ts` collects.
     * A distinct name and a flat type on purpose: both files augment the one global `Window`, so two
     * `__cspViolations` declarations of structurally different shapes is a compile error in whichever
     * of them TypeScript reaches second.
     */
    __packagedViolations?: string[];
    /** Tauri's own bridge. `invoke` is how the webview reaches `cadre_paths` and `cadre_exec`. */
    __TAURI_INTERNALS__?: { invoke(command: string, args?: unknown): Promise<unknown> };
  }
}

let app: ChildProcess;
let browser: Browser;
let page: Page;
let daemon: TransportServer;
let stateDir: string;
let profileDir: string;
/** Console lines that name a refusal, collected for the whole run rather than per test. */
const refusals: string[] = [];
const pageErrors: string[] = [];

/**
 * Exceptions the built bundle already throws, which packaging neither causes nor fixes.
 *
 * `editor-file` raises this one four times from VS Code's TextMate tokenization path. Measured to be
 * pre-existing rather than assumed: the *identical* four errors appear when the same `dist/` is
 * served over plain HTTP and loaded in headless Chromium, with no Tauri, no custom protocol and no
 * CSP header. Tokenization still produces its full palette, which is why nothing had noticed.
 *
 * Listed here rather than dropped, so this suite still fails on any *new* exception, and so the
 * defect stays visible instead of being silently absorbed by a broad `pageErrors.length > 0` skip.
 * It belongs to the workbench, not to the installer, and is reported separately.
 */
const PRE_EXISTING_PAGE_ERRORS = [
  "Cannot destructure property 'applyStateStackDiff'",
];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  if (process.platform !== "win32") {
    throw new Error(
      "the packaged smoke test is Windows-only: it drives the window through WebView2's " +
        "remote-debugging endpoint, which WKWebView and WebKitGTK do not expose. Driving a " +
        "packaged app on macOS or Linux needs tauri-driver and a second harness.",
    );
  }
  const exe = installedApp();
  if (!existsSync(exe)) {
    throw new Error(
      `no installed app at ${exe}.\n` +
        "Build and install one first:\n" +
        "  pnpm --filter @cadre/client tauri build\n" +
        `  "packages/client/src-tauri/target/release/bundle/nsis/${PRODUCT_NAME}_<version>_x64-setup.exe" /S\n` +
        "or point CADRE_PACKAGED_APP at an installed cadre-desktop.exe.",
    );
  }

  daemon = new TransportServer(stubDaemonHost(), { port: 0 });
  await daemon.start();

  // A throwaway state root, so a smoke run neither reads nor writes the developer's own `~/.cadre`.
  stateDir = mkdtempSync(join(tmpdir(), "cadre-packaged-"));

  /**
   * And a throwaway *browser* profile, which matters for two separate reasons.
   *
   * The installed app's webview data lives in `%LOCALAPPDATA%\dev.cadre.desktop\EBWebView` — a real
   * profile a developer has real settings in. Writing `cadre.settings` there to point the window at
   * a stub daemon would overwrite theirs, and clearing it afterwards would delete it. Second, that
   * profile has an HTTP cache: an asset the installer *stopped* shipping could still be served from
   * it, and this suite would pass on bytes that are no longer in the artifact.
   *
   * `WEBVIEW2_USER_DATA_FOLDER` is honoured by the WebView2 loader; verified against this app by
   * launching it with the variable set and finding `EBWebView` created under the given directory.
   */
  profileDir = mkdtempSync(join(tmpdir(), "cadre-packaged-profile-"));

  const port = await freePort();
  app = spawn(exe, [], {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
      WEBVIEW2_USER_DATA_FOLDER: profileDir,
      CADRE_CONFIG_DIR: stateDir,
    },
    // Piped, not ignored, purely so a startup failure has something to say for itself. A Tauri app
    // built with `windows_subsystem = "windows"` normally writes nothing here, but a runtime that
    // refuses to initialise (no WebView2, no desktop session) is exactly the case where it might.
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  // Recorded rather than rethrown: a throw from an EventEmitter callback escapes the test runner as
  // an uncaught exception and kills the worker, which reports as "the suite crashed" instead of "the
  // app would not start". `waitForDevtools` is what surfaces it, with this as the reason.
  let launchError: Error | undefined;
  let exited: string | undefined;
  let output = "";
  app.on("error", (error) => {
    launchError = error;
  });
  app.on("exit", (code, signal) => {
    exited = `exit code ${code}, signal ${signal}`;
  });
  app.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  app.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });

  await waitForDevtools(port, 60_000, () =>
    [
      `  exe:      ${exe}`,
      `  pid:      ${app.pid ?? "(never started)"}`,
      `  state:    ${exited ?? "still running"}`,
      `  output:   ${output.trim() || "(nothing on stdout or stderr)"}`,
      // The two environment facts that decide whether a Tauri window can exist at all. A runner with
      // no WebView2 runtime, or a service session with no desktop, produces exactly this timeout.
      `  webview2: ${webview2Version()}`,
      `  session:  ${processSession()}`,
      `  webviews: ${webviewProcesses()}`,
    ].join("\n"),
  ).catch((error) => {
    throw launchError ? new Error(`could not launch ${exe}: ${launchError.message}`) : error;
  });
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  page = await waitForAppPage(browser, 30_000);

  page.on("console", (message) => {
    if (/Content Security Policy|Refused to/i.test(message.text())) refusals.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await page.addInitScript(() => {
    window.__packagedViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__packagedViolations?.push(
        `${event.effectiveDirective} <- ${event.blockedURI || event.sample}`,
      );
    });
  });
});

test.afterAll(async () => {
  await browser?.close().catch(() => {});
  /**
   * Only this run's own process tree. The webview runs in child processes of the app, so `/T` is
   * required; a kill by image name is not, and would take any other CADRE window on the machine
   * with it. The pid cannot have been recycled onto someone else's process: this `ChildProcess` is
   * never unref'd or reaped, so Windows keeps the handle - and therefore the id - reserved.
   *
   * Reported rather than asserted. A throw here would replace whatever the tests actually found
   * with a teardown error, and a leaked process is a nuisance rather than a wrong result.
   */
  if (app?.pid) {
    const killed = spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "pipe" });
    if (killed.status !== 0) {
      console.warn(
        `[packaged] could not stop the app (pid ${app.pid}): ${killed.stderr?.toString().trim()}`,
      );
    }
  }
  await daemon?.stop();
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });

  /**
   * The webview's processes release their file handles a short while *after* `taskkill` returns, and
   * the profile is hundreds of megabytes of leveldb and cache that would otherwise pile up under
   * `%TEMP%` one copy per run. So: give the handles a moment, retry a few times, and if it still
   * will not go, say where it is and move on.
   *
   * Best-effort by design. `rmSync`'s own `maxRetries` does not cover the `EPERM` Windows raises for
   * a directory that is still mapped, and failing teardown over a temp directory would replace
   * whatever the tests actually found with a housekeeping complaint.
   */
  if (profileDir) {
    let lastError: unknown;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await new Promise((done) => setTimeout(done, 500));
      try {
        rmSync(profileDir, { recursive: true, force: true });
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError) {
      console.warn(`[packaged] left a webview profile behind at ${profileDir}: ${String(lastError)}`);
    }
  }
});

const violationsOn = (target: Page) => target.evaluate(() => window.__packagedViolations ?? []);

// ---------------------------------------------------------------------------

/**
 * The `cadre` binary, resolved and *run* from where the installer put it.
 *
 * `bundle.externalBin` declares `binaries/cadre`, Tauri installs it beside the app executable with
 * the target triple stripped, and `resolve_native_cli` looks there first. Each of those is checked
 * by `paths.rs`'s drift guards on every PR; only a real install exercises the strip-and-place step
 * in between, and only this test runs what lands. It is the whole path now — the Node engine that
 * used to stand behind it is gone, so an installation that fails here is one that does nothing at
 * all.
 *
 * `daemon status --json` is the same command the window already polls every 10 s, so what passes
 * here is what the app does unprompted.
 */
test("the installed app resolves the packaged CLI and can actually run it", async () => {
  const paths = (await page.evaluate(() =>
    window.__TAURI_INTERNALS__!.invoke("cadre_paths"),
  )) as { nativeCli: string | null; stateDir: string; isDev: boolean };

  expect(paths.isDev, "an installed app must not take the repository-checkout branch").toBe(false);
  expect(paths.nativeCli, "the packaged CLI was not found beside the installed app").not.toBeNull();
  // Separator-agnostic: the resolver joins with the platform separator onto a resource dir Windows
  // hands back with backslashes, so the path legitimately comes back mixed. The tail is the claim.
  expect(paths.nativeCli!.replace(/\\/g, "/").endsWith("/cadre.exe")).toBe(true);
  expect(existsSync(paths.nativeCli!)).toBe(true);
  // The regression this file was written for, inherited by the sidecar: a verbatim path is not one
  // `Command` can spawn, so an entry that still carries the prefix is an app that runs nothing.
  expect(paths.nativeCli!.startsWith("\\\\?\\")).toBe(false);
  expect(paths.stateDir).toBe(stateDir);

  const result = (await page.evaluate(() =>
    window.__TAURI_INTERNALS__!.invoke("cadre_exec", {
      args: ["daemon", "status", "--json"],
      timeoutMs: 60_000,
    }),
  )) as { code: number | null; stdout: string; stderr: string; timedOut: boolean };

  expect(result.timedOut, "the packaged CLI did not finish in 60 s").toBe(false);
  // A zero-byte placeholder sidecar, or one that cannot load, shows up here and nowhere else.
  expect(result.stderr, `the packaged CLI failed to start: ${result.stderr}`).not.toMatch(
    /is not recognized|cannot be run|Access is denied|not a valid Win32 application/i,
  );
  // Whether a daemon happens to be running on this machine is not this test's business; that the
  // CLI produced a parseable `--json` body is. Only a binary that ran can do that.
  const status = JSON.parse(result.stdout) as { state?: unknown };
  expect(typeof status.state).toBe("string");
});

/**
 * A stand-in relay that answers just enough of the device flow, and records who visits the
 * verification URL it hands out.
 *
 * `access-control-allow-*` on every response because the window's origin is `tauri://` and the panel
 * `fetch`es this with `content-type: application/json`, which is preflighted. Without the OPTIONS
 * answer the sign-in never starts and the test fails for a reason that has nothing to do with #47.
 */
function deviceFlowProbe(verificationPath: string): {
  server: Server;
  visits: string[];
} {
  const visits: string[] = [];
  const server = createHttpServer((request, response) => {
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type, authorization",
      "access-control-allow-methods": "GET, POST, OPTIONS",
    };
    if (request.method === "OPTIONS") {
      response.writeHead(204, cors);
      response.end();
      return;
    }
    const path = (request.url ?? "").split("?")[0] ?? "";
    if (path === "/auth/device/start") {
      response.writeHead(200, { ...cors, "content-type": "application/json" });
      response.end(
        JSON.stringify({
          deviceCode: "packaged-device-code",
          userCode: "PKGDCODE",
          verificationUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}${verificationPath}`,
          // Long enough that the panel's first poll never comes due inside this test: what is under
          // test is the hop, not the loop.
          interval: 600,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
      );
      return;
    }
    if (path === "/auth/device/poll") {
      response.writeHead(200, { ...cors, "content-type": "application/json" });
      response.end(JSON.stringify({ status: "authorization_pending" }));
      return;
    }
    // Anything else is the browser arriving. Recorded by path, so a favicon request cannot be
    // mistaken for the visit that matters.
    if (path === verificationPath) visits.push(request.url ?? "");
    response.writeHead(200, { ...cors, "content-type": "text/html; charset=utf-8" });
    response.end(
      "<!doctype html><title>CADRE test probe</title>" +
        "<p>This tab was opened by CADRE's packaged smoke test. You can close it.",
    );
  });
  return { server, visits };
}

/**
 * The window the user opens, against a daemon: it lists conversations and opens one.
 *
 * `app-boot.spec.ts` proves this over HTTP in Chromium. Here it runs over `tauri://`, with the
 * embedded assets, under Tauri's own CSP header - the three things that only exist once packaged.
 */
test("the packaged window boots against a daemon and opens a session", async () => {
  const settings = {
    daemonUrl: `ws://127.0.0.1:${daemon.port}`,
    userId: "packaged-user",
    name: "Packaged User",
    themeId: "quiet-editorial",
    themeMode: "dark",
    servers: [],
    pinnedWorkspaces: [],
  };
  // Written into the window's own storage and then reloaded, because there is no fresh profile to
  // seed: this is the installed app's data directory, not a browser context Playwright created.
  await page.goto("http://tauri.localhost/");
  await page.evaluate(
    ([key, value]) => window.localStorage.setItem(key, value),
    ["cadre.settings", JSON.stringify(settings)] as const,
  );

  const response = await page.goto("http://tauri.localhost/index.html");
  expect(response?.status()).toBe(200);

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats, "the CHATS view never rendered - did the workbench start?").toBeVisible({
    timeout: 60_000,
  });
  await expect(chats.getByText("This machine")).toBeVisible({ timeout: 30_000 });

  const row = chats.getByRole("button", { name: /^open session Ship an installer/ });
  await expect(row, "the daemon's session never reached the chat list").toBeVisible();
  await row.click();
  await expect(
    page.locator(`[data-cadre-session-pane][data-session-id='${SESSION.sessionId}']`),
  ).toHaveCount(1, { timeout: 30_000 });
  await expect(page.getByText(TRANSCRIPT_LINE)).toBeVisible({ timeout: 30_000 });

  expect(pageErrors, `the packaged entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
  expect(await violationsOn(page)).toEqual([]);
});

/**
 * The browser hop, end to end, answered by whether an HTTP request arrives rather than by looking at
 * the screen.
 *
 * This is the regression from #47 and the one defect in this file that **only** a packaged window
 * can show. Measured in the installed 0.1.0 app: `window.open(url, "_blank")` returns `null`, reaches
 * no browser, opens no in-app window and logs nothing, with and without a user gesture. The device
 * flow is the only way a human signs in from the desktop app, so that made an installed app
 * impossible to sign into - and every gate in the repo missed it, because the one scenario that
 * renders `LoginPanel` passes `openBrowser={() => {}}`.
 *
 * So this drives the **real join flow** in the installed window rather than invoking the new
 * command directly: the rail's server corner, its `Join a server...` item, a relay URL typed into
 * the real field, the real submit. Everything between the button and the OS is production code -
 * `LoginPanel`'s default opener, `tauriPlatform.openExternal`, the IPC, `browser.rs`. Invoking the
 * command on its own would stay green if the panel went back to `window.open` tomorrow, which is
 * exactly how this bug lived.
 *
 * Only reachable against an installed build (`playwright.packaged.config.ts`; the default config
 * ignores this file), so the locators below are retargeted with the rest of the suite but not
 * re-measured here. They are not the whole story: the device flow this asserts was removed from the
 * desktop when password sign-in landed, so the `PKGDCODE` half below has nothing to match and the
 * test needs rewriting against the flow that replaced it - the same issue that owns the flow's
 * return as a QR / mobile approval, noted in `scenarios.spec.ts`.
 *
 * *This test opens a real browser window on the machine that runs it*, at a `127.0.0.1` page that
 * says so. That is unavoidable: anything less is not evidence that the hop works.
 *
 * Ordered after the boot test on purpose (this file is `mode: "serial"`): that one writes
 * `cadre.settings` into the installed app's own storage, which is what makes the workbench - and so
 * the rail this clicks - come up at all.
 */
test("the sign-in panel hands its verification URL to a real browser", async () => {
  // Measured between 21 s and 2.1 min on the same machine across consecutive runs - the workbench
  // re-boot and the OS browser's own cold start, neither of which this app controls. `test.slow()`
  // triples the file's 180 s budget rather than leaving "slow machine" and "broken app" to a coin
  // flip; the assertions below keep their own, tighter deadlines.
  test.slow();
  const VERIFY_PATH = "/cadre-issue-47-verify";
  const { server, visits } = deviceFlowProbe(VERIFY_PATH);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const relayUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const visited = async (atLeast: number, withinMs: number): Promise<boolean> => {
    const until = Date.now() + withinMs;
    while (Date.now() < until) {
      if (visits.length >= atLeast) return true;
      await new Promise((done) => setTimeout(done, 200));
    }
    return visits.length >= atLeast;
  };

  try {
    // The control, from inside the real window: the expression this fix replaced, at the same URL.
    // Logged rather than asserted - it measures WebView2's behaviour, not this app's, and a runtime
    // that started honouring it would be good news rather than a failure.
    const windowOpenResult = await page.evaluate((target) => {
      const opened = window.open(target, "_blank");
      return opened === null ? "null" : "a window";
    }, `${relayUrl}${VERIFY_PATH}?via=window.open`);
    console.log(
      `[packaged] control: window.open returned ${windowOpenResult} and reached the URL: ` +
        `${await visited(1, 4_000)}`,
    );
    const before = visits.length;

    // The app the user installed, signing in the way the user signs in.
    await page.goto("http://tauri.localhost/index.html");
    await expect(
      page.getByRole("region", { name: "chats" }),
      "the workbench never started, so there was no rail to join a server from",
    ).toBeVisible({ timeout: 60_000 });

    // By attribute: Radix's menu is modal, so the trigger goes `aria-hidden` once it is open.
    await page.locator('button[aria-label="servers"]').click();
    await page.getByRole("menuitem", { name: "join a server" }).click();
    /*
     * Not matched by title any more, because the title now depends on the build.
     *
     * `installer.yml` sets `CADRE_OFFICIAL_RELAY_URL`, so the dialog this opens goes straight to
     * that relay's sign-in form ("Sign in") and the address box is one line further down. A
     * packaged build made without the variable has no official relay and opens on the box itself
     * ("Join a server"), which is why the hop below is conditional rather than assumed.
     */
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const useCustom = dialog.getByRole("button", { name: "Use a custom relay" });
    if (await useCustom.isVisible().catch(() => false)) await useCustom.click();
    await dialog.getByLabel("invite link or address").fill(relayUrl);
    await dialog.getByRole("button", { name: "Continue" }).click();

    // The device code arrived, so the panel is on the screen whose whole job is the browser hop.
    await expect(dialog.getByText("PKGDCODE")).toBeVisible({ timeout: 30_000 });

    expect(
      await visited(before + 1, 30_000),
      "no HTTP request reached the verification URL - the installed app still cannot hand a " +
        "sign-in URL to a browser, which is exactly issue #47",
    ).toBe(true);

    // The fallback ships too: the address is on screen, so a hop that fails for reasons outside the
    // app's control is an inconvenience rather than a dead end.
    await expect(dialog.getByTestId("verification-url")).toHaveText(`${relayUrl}${VERIFY_PATH}`);

    // And the guard that keeps the new command from being a general-purpose "run this" verb. A
    // Rust-side check, exercised here through the IPC it protects.
    const refusal = await page.evaluate(() =>
      window
        .__TAURI_INTERNALS__!.invoke("open_external_url", {
          url: "file:///C:/Windows/System32/calc.exe",
        })
        .then(() => "resolved")
        .catch((error: unknown) => String(error)),
    );
    expect(refusal, "a file: URL must never reach the OS handler").toMatch(/only http and https/);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
});

/**
 * The policy as *served*, which is not the policy as configured.
 *
 * Tauri delivers `app.security.csp` as a response header and adds its own nonce and hash sources to
 * `script-src` so its injected bootstrap can run - the reason `csp.spec.ts` forbids a meta tag in
 * the built HTML. So this asserts containment per directive rather than string equality: every
 * source the repository configured must still be there, and `script-src` may only have *gained*
 * nonce/hash sources.
 */
test("Tauri serves the configured policy, with only its own script sources added", async () => {
  const response = await page.goto("http://tauri.localhost/index.html");
  const served = (await response!.allHeaders())["content-security-policy"];
  expect(served, "the packaged app served no CSP header at all").toBeTruthy();

  const parse = (policy: string) =>
    new Map(
      policy
        .split(";")
        .map((directive) => directive.trim())
        .filter(Boolean)
        .map((directive) => {
          const [name, ...sources] = directive.split(" ");
          return [name!, sources] as const;
        }),
    );

  const configured = parse(CONFIGURED_CSP);
  const actual = parse(served!);
  for (const [name, sources] of configured) {
    expect(actual.has(name), `the served policy dropped \`${name}\``).toBe(true);
    for (const source of sources) {
      expect(actual.get(name), `the served \`${name}\` dropped \`${source}\``).toContain(source);
    }
  }
  // Anything Tauri added to script-src must be a nonce or a hash. A bare host or `'unsafe-inline'`
  // appearing here would mean the shipped policy is weaker than the reviewed one.
  const added = (actual.get("script-src") ?? []).filter(
    (source) => !(configured.get("script-src") ?? []).includes(source),
  );
  for (const source of added) {
    expect(source, `Tauri added a non-nonce script source: ${source}`).toMatch(
      /^'(nonce-|sha(256|384|512)-)/,
    );
  }
  // The collector is reinstalled per document, so this covers the navigation above rather than the
  // whole run - which is the point: a header this test just proved correct must also be one the
  // page can live under.
  expect(await violationsOn(page)).toEqual([]);
});

/**
 * Codicons, webfonts, workers and `onig.wasm`, in the packaged window.
 *
 * The editor scenario is used rather than the app entry because it is the one surface that pulls all
 * four at once, and it ships in the bundle (`csp.spec.ts` asserts `dist/scenarios.html` exists, and
 * everything in `dist` is embedded in the executable). Loaded over `tauri://` under the real header,
 * so a font blocked by `font-src`, a worker blocked by `worker-src`, or a WASM compile blocked by
 * the absence of `'wasm-unsafe-eval'` fails here rather than in production.
 */
test("codicons, webfonts, workers and the TextMate wasm all survive packaging", async () => {
  await gotoScenario(page, "editor-file", { base: "http://tauri.localhost", timeout: 60_000 });
  // Tokenization, theme resolution and worker startup are all async, and nothing here is asserting
  // a deadline - only that the packaged app reaches the same place the browser harness does.
  await page.waitForTimeout(4_000);

  const loaded = await page.evaluate(async () => {
    await document.fonts.ready;
    const faces = [...document.fonts];
    const icon = document.querySelector<HTMLElement>(".codicon");
    return {
      // `document.fonts.check()` is not usable for an icon font: it tests a space by default and
      // codicon has no glyph for one, so it reports false on a perfectly loaded face. The FontFace's
      // own status is the fact worth asserting.
      codicon: faces.some((face) => face.family === "codicon" && face.status === "loaded"),
      iconFamily: icon ? getComputedStyle(icon).fontFamily : null,
      iconWidth: icon ? icon.getBoundingClientRect().width : 0,
      webfonts: faces.filter((face) => face.status === "loaded" && face.family !== "codicon").length,
      // A request that 404s or is refused still produces an entry, with a zero decoded body.
      empty: performance
        .getEntriesByType("resource")
        .filter((entry) => /\.(ttf|woff2?|wasm)$/.test(entry.name))
        .filter((entry) => (entry as PerformanceResourceTiming).decodedBodySize === 0)
        .map((entry) => entry.name),
      // Named and sized, not just "something ending in .wasm": Tauri answers a missing asset with a
      // 404 whose body is still a body, so "an entry exists" and "its decoded size is not zero"
      // would both hold for a `onig.wasm` the installer forgot to ship. The real one measures
      // 466,610 bytes; a floor of 100 KiB separates it from any error page.
      onigBytes: Math.max(
        0,
        ...performance
          .getEntriesByType("resource")
          .filter((entry) => /onig[^/]*\.wasm$/.test(entry.name))
          .map((entry) => (entry as PerformanceResourceTiming).decodedBodySize),
      ),
    };
  });

  expect(loaded.codicon, "the codicon font never loaded in the packaged window").toBe(true);
  expect(loaded.iconFamily, "a .codicon element is not rendering in the codicon face").toContain(
    "codicon",
  );
  expect(loaded.iconWidth).toBeGreaterThan(0);
  expect(loaded.webfonts, "no @fontsource webface loaded").toBeGreaterThan(0);
  expect(loaded.empty, "a font or wasm asset was served empty or refused").toEqual([]);
  expect(
    loaded.onigBytes,
    "onig.wasm was not served, or was served as something far too small to be it",
  ).toBeGreaterThan(100 * 1024);

  // Workers, from the app's own origin, and **both** of them: VS Code's TextMate tokenizer and
  // Monaco's editor worker. Asserting only "at least one" would let the tokenizer fail silently and
  // still pass, which is exactly the regression `worker-src` would cause.
  const workers = page.workers().map((worker) => worker.url());
  expect(workers.length, `expected the tokenizer and editor workers, got ${workers}`).toBeGreaterThanOrEqual(2);
  expect(
    workers.some((url) => /editor\.worker/.test(url)),
    `Monaco's editor worker is not running: ${workers}`,
  ).toBe(true);
  for (const url of workers) expect(url).toContain("tauri.localhost");

  // And the payoff: more than one token colour means `onig.wasm` compiled under
  // `script-src 'wasm-unsafe-eval'` and the grammar tokenized. Without it every line is one colour.
  const colours = await page.evaluate(() => {
    const lines = document.querySelector(".monaco-editor .view-lines");
    const seen = new Set<string>();
    for (const span of lines?.querySelectorAll("span[class]") ?? []) {
      seen.add(getComputedStyle(span).color);
    }
    return [...seen];
  });
  expect(colours.length, "the editor rendered in a single colour - TextMate did not tokenize").toBeGreaterThan(1);

  expect(await violationsOn(page)).toEqual([]);
  expect(refusals, `the packaged window refused something: ${refusals[0] ?? ""}`).toEqual([]);
  // `pageErrors` accumulates for the whole run, so this covers the CSP test's navigation too - the
  // one document nothing else asserts an exception count against.
  expect(
    pageErrors.filter((error) => !PRE_EXISTING_PAGE_ERRORS.some((known) => error.includes(known))),
    `the packaged window threw: ${pageErrors[0] ?? ""}`,
  ).toEqual([]);
});

/**
 * **The canary the whole plugin-editor isolation fix exists for.** Every other test in this file
 * (and every test in `e2e/csp.spec.ts`) runs in a browser with no Tauri runtime in it, or in a
 * packaged window against the *main* frame -- none of them can say anything about a **second**
 * frame's IPC standing, because none of them can create one under a real WebView2. This one does.
 *
 * The defect: `asset-studio.html` used to be served from `tauri://localhost`, the same origin the
 * main window itself loads from. Tauri's IPC layer classifies a frame's origin from the URL that
 * frame's own script reports (`webview.rs`'s `is_local_url`), and a `tauri://localhost` frame is
 * `Origin::Local` -- which matches this window's `core:default` capability regardless of whether
 * that frame is `sandbox="allow-scripts"` with no `allow-same-origin`. WebView2 injects Tauri's IPC
 * bootstrap into *every* frame it creates irrespective of `sandbox` (Microsoft's own
 * `AddScriptToExecuteOnDocumentCreated` runs on subframes too), so the sandbox attribute alone
 * never stopped a compromised plugin from calling `cadre_exec`, `cadre_credentials_upsert`, or any
 * of this window's other commands -- it only stopped the DOM access the attribute actually
 * governs. See `src/workbench/pluginFrameLoader.ts`'s header for the full argument and the fix:
 * the frame's document is a `srcdoc` document -- `about:srcdoc`, a URL this app does not serve and
 * no capability matches -- so `Origin::Remote` refuses every command at the Rust core, with or
 * without the injected global still existing in that frame's JS context. (An earlier fix served the
 * frame from an isolated loopback origin; WebKit refuses that as mixed content under `tauri://`.)
 *
 * What this test asserts, against the **real** WebView2 window this file already drives:
 *
 * - The plugin frame has no `src` at all, only `srcdoc`: never `tauri://localhost` or
 *   `https://tauri.localhost`.
 * - If `window.__TAURI_INTERNALS__` exists inside that frame at all (WebView2's injection may or
 *   may not still reach a cross-origin frame; this test does not assume either way), calling
 *   `invoke("cadre_paths")` from it does not resolve with a real answer -- it either has no bridge
 *   to call, or the call is refused by the ACL.
 * - The **main** frame's own `invoke("cadre_paths")` still resolves normally, so this is a
 *   narrowing of the plugin frame's standing rather than a break in Tauri's IPC generally.
 *
 * **Not executed on this checkout's development host.** This suite is Windows-only by construction
 * (`beforeAll` above throws immediately on any other platform) because it drives the packaged
 * window over WebView2's CDP endpoint, which only Windows exposes. It runs on CI via
 * `.github/workflows/installer.yml`'s `pnpm --filter @cadre/client test:packaged` step, which is
 * `workflow_dispatch`-gated (see that workflow's own header) -- so this canary is *runnable*, and
 * proven correct as TypeScript and against this file's own conventions, but its actual pass/fail
 * on real WebView2 has not been observed from this session and must be watched the first time this
 * workflow runs after this change lands.
 */
test("the plugin editor frame cannot invoke a Tauri command, while the main frame still can", async () => {
  await gotoScenario(page, "buddy-plugin-pane", { base: "http://tauri.localhost", timeout: 60_000 });
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  await openAssetStudio(page);
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

  const frames = page.locator("[data-cadre-plugin-pane] iframe");
  await expect(frames).toHaveCount(1);
  await expect(frames).toHaveAttribute("sandbox", "allow-scripts allow-downloads");

  const studio = frames.contentFrame().getByTestId("asset-studio");
  await expect(studio, "the plugin frame never rendered - did the shipped CSP get the frame's script hashes?").toBeVisible({
    timeout: 30_000,
  });
  await expect(studio.locator(".project-switcher select option")).toHaveText([ASSET_STUDIO_FIXTURE_PROJECT_NAME]);

  // The frame is a `srcdoc` document -- no URL on `tauri://localhost` at all, which is what keeps
  // Tauri's IPC from ever classifying it as local.
  expect(await frames.getAttribute("src"), "the plugin frame must not have a URL").toBeNull();
  expect(await frames.getAttribute("srcdoc"), "the plugin frame must carry its document inline").toContain("<script type=\"module\">");

  const frameHandle = await frames.elementHandle();
  const pluginFrame = await frameHandle?.contentFrame();
  const invokeOutcome = await pluginFrame?.evaluate(async () => {
    if (typeof window.__TAURI_INTERNALS__ === "undefined") return { hadBridge: false };
    try {
      const result = await window.__TAURI_INTERNALS__.invoke("cadre_paths");
      return { hadBridge: true, resolved: true, result };
    } catch (error) {
      return { hadBridge: true, resolved: false, error: String(error) };
    }
  });
  expect(invokeOutcome, "could not evaluate inside the plugin frame at all").toBeTruthy();
  if (invokeOutcome!.hadBridge) {
    expect(
      invokeOutcome!.resolved,
      `the plugin frame's invoke("cadre_paths") resolved: ${JSON.stringify(invokeOutcome)} -- ` +
        "the isolation fix did not take effect: this frame must never reach a real command answer",
    ).toBe(false);
  }

  // The narrowing is of the *plugin frame's* standing, not of Tauri IPC generally: the main
  // window's own bridge must still answer normally.
  const mainFrameResult = await page.evaluate(() => window.__TAURI_INTERNALS__!.invoke("cadre_paths"));
  expect(mainFrameResult, "the main frame's own invoke stopped working").toBeTruthy();
});

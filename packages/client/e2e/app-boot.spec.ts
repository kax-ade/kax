/**
 * Does the real application entry actually boot?
 *
 * Every other gate in this repo loads `scenarios.html`, which mounts components through
 * `src/scenarios/registry.tsx` and never evaluates `src/main.tsx`. So the application's own entry —
 * theme bootstrap, the workbench initialisation, the boot connect, the local-daemon provider, and
 * the `createRoot(...).render(...)` that depends on all of them having not thrown — had no
 * end-to-end coverage at all. A blank window is exactly the failure that hides there: every unit
 * test, screenshot and scenario stays green because none of them load the page the user opens.
 *
 * This runs against the **built** output rather than the dev server, because the production bundle
 * is what ships and has already been observed to differ (the TextMate worker behaves differently
 * under it).
 */
import { test, expect, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { TransportServer, type ReplyContext, type SessionHost } from "@cadre/transport";
import type {
  ClientCommandMsg,
  DaemonEventMsg,
  ProjectInfo,
  SessionSummary,
} from "@cadre/protocol";

const DIST = resolve(fileURLToPath(new URL("../dist", import.meta.url)));

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

let server: Server;
let origin: string;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const url = (req.url ?? "/").split("?")[0]!;
    const rel = url === "/" ? "index.html" : decodeURIComponent(url).replace(/^\//, "");
    const file = normalize(join(DIST, rel));
    // Refuse anything that escapes the build directory.
    if (!file.startsWith(DIST) || !existsSync(file)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});

test("the application entry renders rather than leaving a blank page", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await page.goto(`${origin}/index.html`);
  // The shell is the first thing the user sees; if main.tsx threw, #root stays empty forever.
  await expect(page.locator("#root")).not.toBeEmpty({ timeout: 15_000 });

  const rendered = await page.evaluate(() => document.getElementById("root")?.innerHTML.length ?? 0);
  expect(rendered, "#root should contain a real tree, not a stub").toBeGreaterThan(1_000);

  // A module-level throw in the entry aborts evaluation before render, so surface it plainly rather
  // than as an unexplained empty root.
  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});

test("the shell's own chrome is present, not just some DOM", async ({ page }) => {
  await page.goto(`${origin}/index.html`);
  await expect(page.locator("#root")).not.toBeEmpty({ timeout: 15_000 });

  // Something recognisably CADRE, so a rendered error page cannot pass as success.
  await expect(page.getByText("CADRE").first()).toBeVisible();
});

// ---------------------------------------------------------------------------
// The app with a daemon behind it
// ---------------------------------------------------------------------------

/**
 * Why the two tests above were not enough, and why this section exists.
 *
 * Both of them assert that *something* rendered. Neither says a word about the thing the window is
 * for: the list of conversations, and opening one. So the app could - and did - boot to a shell
 * with an empty CHATS pane while all 237 e2e tests stayed green, because every other spec loads
 * `scenarios.html`, whose entry (`src/scenarios/main.tsx`) seeds the store *before* it starts the
 * workbench and never runs `src/main.tsx`'s ordering at all.
 *
 * These drive the real entry against a real WebSocket daemon (the same `TransportServer` cadred
 * serves on), reached the way the app reaches one: `daemonUrl` out of persisted settings, dialled by
 * `bootConnect`. Three separate facts are asserted separately, because they fail for different
 * reasons and a single "it works" assertion cannot tell them apart:
 *
 * 0. the two workbench **parts** are attached - the regression this section was written for left
 *    them empty, and the CHATS pane's own DOM *existed* inside the detached sidebar the whole time,
 *    so an existence check on the pane would have passed while the window showed nothing;
 * 1. the CHATS **pane** is on screen - a failed or late view registration leaves nowhere for the
 *    list to render, which looks identical to an empty list;
 * 2. the list **populates** - the daemon's roster reached the pane's React tree;
 * 3. a session **opens** and its transcript has content - the editor part, the pane bridge and the
 *    windowed transcript all work against a store that was filled after the workbench came up.
 */

const SESSION: SessionSummary = {
  sessionId: "boot-session",
  machineId: "local",
  vendor: "claude",
  cwd: "C:/work/cadre",
  name: "Fix the boot ordering",
  projectId: "project-boot",
  status: "running",
  startedAt: "2026-08-10T12:00:00.000Z",
  modifiedAt: "2026-08-10T12:30:00.000Z",
  lastSeq: 1,
  class: "app-managed",
};

const PROJECT: ProjectInfo = {
  projectId: "project-boot",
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

/**
 * A second session, running in a terminal, so the PTY view is exercised on the entry that ships.
 *
 * `mode: "pty"` is what gates the terminal entry in the view switch, exactly as a worktree gates the
 * diff. Its own session rather than a rebind of the first: this spec is about the app coming up and
 * rendering, not about the rebind path, which `e2e/terminal.spec.ts` drives.
 */
const PTY_SESSION: SessionSummary = {
  sessionId: "boot-terminal",
  machineId: "local",
  vendor: "claude",
  cwd: "C:/work/cadre",
  name: "Run it in a terminal",
  projectId: "project-boot",
  status: "running",
  startedAt: "2026-08-10T12:05:00.000Z",
  modifiedAt: "2026-08-10T12:31:00.000Z",
  lastSeq: 0,
  class: "app-managed",
  mode: "pty",
};

/** One line of agent output, so "the pane opened" and "the pane has content" stay distinguishable. */
const TRANSCRIPT_LINE = "The ordering invariant is restored.";

/** The same, for the byte channel: text that can only be on screen if the snapshot was rendered. */
const TERMINAL_LINE = "42 passed";

/**
 * The smallest daemon that can answer a boot: a roster, a project list, and a transcript on attach.
 *
 * Deliberately the real `TransportServer` rather than a hand-rolled socket, so the frame encoding,
 * the protocol-version handshake and the reply routing are the ones cadred uses.
 */
function stubDaemonHost(received: ClientCommandMsg[] = []): SessionHost {
  return {
    handle(command: ClientCommandMsg, ctx: ReplyContext) {
      received.push(command);
      if (command.type === "session.list") {
        ctx.reply({ type: "session.list.result", sessions: [SESSION, PTY_SESSION] });
        return;
      }
      if (command.type === "project.list") {
        ctx.reply({ type: "project.list.result", projects: [PROJECT] });
        return;
      }
      /**
       * The terminal channel, answered the way `PtyBridge` answers it: exactly one snapshot, then
       * deltas. `seq: -1` on the snapshot is what a bridge reports for a ring with nothing in it yet,
       * so the first chunk is seq 0 - the off-by-one this client has to get right.
       */
      if (command.type === "pty.attach") {
        ctx.reply({
          type: "pty.snapshot",
          sessionId: command.sessionId,
          cols: 80,
          rows: 24,
          seq: -1,
          dataB64: Buffer.from("$ pnpm test\r\n").toString("base64"),
          truncated: false,
        } satisfies DaemonEventMsg);
        ctx.reply({
          type: "pty.output",
          sessionId: command.sessionId,
          seq: 0,
          dataB64: Buffer.from(`${TERMINAL_LINE}\r\n`).toString("base64"),
        } satisfies DaemonEventMsg);
        return;
      }
      if (command.type === "session.attach") {
        ctx.reply({
          type: "session.event",
          sessionId: command.sessionId,
          seq: 1,
          ts: "2026-08-10T12:30:00.000Z",
          event: { kind: "assistant_text", data: { text: TRANSCRIPT_LINE } },
        } satisfies DaemonEventMsg);
        /**
         * The activity edge, replayed on attach exactly as `manager.ts` does for a session with a
         * terminal - and **on `session.attach`**, not on `pty.attach`: `pty.activity` is broadcast
         * precisely so a chat-only view never has to subscribe to the bytes (§7.2 R1).
         *
         * This is the only place in the suite where the signal crosses a real socket and protocol's
         * own decoder, which is the half a mock transport cannot exercise.
         */
        if (command.sessionId === PTY_SESSION.sessionId) {
          ctx.reply({ type: "pty.activity", sessionId: command.sessionId, idle: false } satisfies DaemonEventMsg);
        }
      }
    },
    onEvent() {
      return () => {};
    },
  };
}

let daemon: TransportServer | undefined;
/** Every command the stub received, so a keystroke's journey out of the app can be asserted. */
let received: ClientCommandMsg[] = [];

/** Point the app's persisted `daemonUrl` at the stub, before any of its own scripts run. */
async function bootAgainstStubDaemon(page: Page): Promise<void> {
  received = [];
  daemon = new TransportServer(stubDaemonHost(received), { port: 0 });
  await daemon.start();
  const settings = {
    daemonUrl: `ws://127.0.0.1:${daemon.port}`,
    userId: "boot-user",
    name: "Boot User",
    themeId: "quiet-editorial",
    themeMode: "dark",
    relayAccounts: [],
    pinnedWorkspaces: [],
  };
  await page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key as string, value as string),
    ["cadre.settings", JSON.stringify(settings)] as const,
  );
  await page.goto(`${origin}/index.html`);
}

test.afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
});

test("the real entry shows the daemon's conversations, and opens one", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await bootAgainstStubDaemon(page);

  // 0. Both parts are attached. `.part` is VS Code's own class on the element it moves into our
  //    slot, so an empty wrapper here means React positioned a box that nothing ever filled - which
  //    is a window with no sidebar and no editor in it, and no thrown error to explain that.
  for (const part of ["sidebar", "editor"]) {
    await expect(
      page.locator(`[data-workbench-part='${part}'] .part`),
      `the ${part} part never attached - did an effect sample "is the workbench started" before it was?`,
    ).toHaveCount(1, { timeout: 30_000 });
  }

  // 1. The pane is on screen. `ChatList` is not a child of `AppShell`: it is mounted through a
  //    registered VS Code custom view, so this failing means the registration, the portal or the
  //    whole workbench start did not happen - not that the list is empty.
  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats, "the CHATS view never rendered - did the workbench start?").toBeVisible({
    timeout: 30_000,
  });

  // 2. The list populates from the daemon's roster.
  await expect(chats.getByText("This machine")).toBeVisible({ timeout: 15_000 });
  const row = chats.getByRole("button", { name: /^open session Fix the boot ordering/ });
  await expect(row, "the daemon's session never reached the chat list").toBeVisible();

  // 3. Opening it produces a session pane with the transcript in it. `toHaveCount(1)`, because the
  //    pane host is what the editor part mounts our React tree into.
  await row.click();
  await expect(
    page.locator(`[data-cadre-session-pane][data-session-id='${SESSION.sessionId}']`),
  ).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByText(TRANSCRIPT_LINE)).toBeVisible({ timeout: 15_000 });

  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});

/**
 * The terminal, on the entry that ships.
 *
 * Every other terminal gate loads `scenarios.html`, whose entry starts the workbench *before* it
 * renders. A view that works there and not in the app is precisely the failure this repo has already
 * shipped once - the parts came up empty because an effect sampled "is the workbench started" a single
 * time - so the terminal is opened here the way a user opens it: click the session, click Terminal in
 * the view switch, and let the editor part build the pane.
 */
test("the real entry opens a terminal tab and renders the daemon's bytes into it", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await bootAgainstStubDaemon(page);

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats, "the CHATS view never rendered - did the workbench start?").toBeVisible({
    timeout: 30_000,
  });
  await chats.getByRole("button", { name: /^open session Run it in a terminal/ }).click();
  await expect(
    page.locator(`[data-cadre-session-pane][data-session-id='${PTY_SESSION.sessionId}']`),
  ).toHaveCount(1, { timeout: 15_000 });

  // The switch offers the terminal because the *binding* is a PTY, and clicking it opens a second tab
  // for the same session - which only works because view kind is part of editor identity.
  await page.getByRole("group", { name: "session views" }).getByRole("button", { name: "Terminal" }).click();
  await expect(
    page.locator(`[data-cadre-session-pane][data-session-kind='terminal'][data-session-id='${PTY_SESSION.sessionId}']`),
  ).toHaveCount(1, { timeout: 15_000 });

  // The bytes are on screen: the snapshot, and the delta that followed it.
  const rows = page.locator(".xterm-rows");
  await expect(rows).toContainText("pnpm test", { timeout: 15_000 });
  await expect(rows).toContainText(TERMINAL_LINE);

  /**
   * Activating the tab puts the keyboard *in the terminal*, with nothing focusing it by hand.
   *
   * The editor pane focuses one opted-in element (`workbench/panes.tsx`), and until this increment the
   * only marker it knew was the transcript composer - so a terminal tab would have taken focus on the
   * container and typed nowhere. Switching away and back is what makes this the pane's `focus()` rather
   * than the click landing on the textarea.
   */
  await page.locator(".tabs-container .tab", { hasText: PTY_SESSION.name! }).first().click();
  // The transcript tab really did take the keyboard, so the terminal has genuinely lost it.
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("Message");

  /**
   * On the transcript tab, two things only the shipping entry can prove, both of them facts that had to
   * survive a real socket and protocol's own decoder.
   *
   * **The binding's size**: `SessionSummary` carries `mode` but not `cols`/`rows`, so the only way this
   * button can name 80x24 is that the daemon's `pty.snapshot` reached the store through the production
   * transport. It is the affordance changing the size lives behind, and it reads as a size, not a handle.
   *
   * **The live activity light** (§7.2 R1), from the `pty.activity` this stub replays on attach the way
   * `cadred` does. Turn-granular events mean this transcript lags the terminal, so the standing note
   * says that and the light says whether the terminal is working *now*. Every other gate for it uses the
   * mock transport, which skips `decodeDaemonEvent` - so this is the one that would fail if the frame
   * did not survive the wire.
   */
  await expect(page.getByRole("button", { name: "Size: 80 × 24…" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByLabel("turn granularity")).toContainText("a whole turn at a time");
  await expect(page.getByLabel("terminal activity")).toHaveAttribute("data-pty-activity", "busy");

  await page.locator(".tabs-container .tab", { hasText: "(terminal)" }).click();
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-cadre-terminal")))
    .toBe("");

  // And typing into it reaches the daemon as `pty.input` - the half a screenshot cannot show.
  await page.keyboard.press("Enter");
  await expect
    .poll(() => received.filter((command) => command.type === "pty.input").length)
    .toBeGreaterThan(0);
  expect(received.find((command) => command.type === "pty.input")).toMatchObject({
    sessionId: PTY_SESSION.sessionId,
    // base64 of CR: the raw byte a terminal sends for Enter.
    dataB64: "DQ==",
  });

  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});

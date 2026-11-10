/**
 * The Content-Security-Policy gate.
 *
 * `app.security.csp` used to be `null` - no policy at all - which is what made the
 * Rust `cadre_exec` argv allowlist the only thing standing between a webview
 * compromise and local execution (bundled-daemon design 12.4, risk 7 in 16).
 * This spec is what keeps the policy honest, because the webview now hosts the VS
 * Code workbench and a policy that quietly breaks the editor is worse than none:
 * someone would just set it back to `null`.
 *
 * It runs against the **built** bundle, not the vite dev server, for two reasons:
 * dev injects an inline react-refresh preamble that `script-src 'self'` would
 * block (so the policy is deliberately build-only, see `cspMeta` in
 * vite.config.ts), and the thing worth gating is what ships.
 *
 * ### Why each directive looks the way it does
 *
 * Every relaxation below was measured, not guessed: the whole scenario set was
 * loaded under the strictest possible policy in `Content-Security-Policy-Report-Only`
 * mode and the reported violations are exactly this list.
 *
 * - `default-src 'self'` - everything is bundled; nothing is fetched from a CDN.
 * - `script-src 'self' 'wasm-unsafe-eval' blob: 'sha256-…'` - `'wasm-unsafe-eval'` is **required**:
 *   `vscode-oniguruma` compiles `onig.wasm` on the main thread for TextMate
 *   grammars, and without it every buffer renders in one colour. `'unsafe-eval'`
 *   is **not** needed - there is no `eval` or `new Function` in the bundle. The one hash is the
 *   plugin frame **loader**'s inline module (`dist-plugin/plugin-frame-loader.html`, hashed by
 *   `scripts/plugin-frame-csp.mjs`): the only frame document the app ships. A plugin package's own
 *   frame document is never hashed -- it may have been installed after this policy was compiled into
 *   the app -- so the loader receives it from the host over `postMessage` and runs each of its
 *   `<script type="module">`s as a `blob:` import inside the sandboxed frame, which is what `blob:`
 *   admits (spec 2026-09-08 §3.3). That widening is small: a `blob:` script URL can only be minted by
 *   script already running in the page, so it grants nothing to an attacker who cannot already
 *   execute script -- the case the hash list exists for. `data:` is deliberately absent, because a
 *   `data:` script needs no prior execution.
 * - `style-src 'self' 'unsafe-inline'` - unavoidable. VS Code's theme and layout
 *   services inject `<style>` elements at runtime (`style-src-elem`) and set
 *   `style="..."` attributes (`style-src-attr`). Neither can carry a nonce, because
 *   neither goes through our HTML.
 * - `img-src 'self' data: blob:` / `font-src 'self' data:` - `data:` fonts come from the
 *   `@fontsource` CSS, while `data:` images are VS Code's inline SVG icons. `blob:` images are
 *   model textures and plugin previews assembled from bytes already in the page. All are inert.
 * - `connect-src ... data:` - also **required**, and surprising: the
 *   `*-default-extension` packages register their `package.json` and grammar files
 *   as `data:application/json;base64` URLs and the overlay filesystem `fetch()`es
 *   them. A `data:` fetch reaches nothing but bytes already in the bundle.
 * - `connect-src ... http: https: ws: wss:` - the honest hole. The relay origin is
 *   typed in by the user at runtime (`LoginPanel`), and `deploy/README.md`
 *   documents plaintext relays at `http://<host>:8787`, so no static host list can
 *   be right. Narrowing this needs either an https-only relay rule or a per-window
 *   CSP rewritten in Rust once the relay is known.
 * - `connect-src ... ipc: http://ipc.localhost` - Tauri's own IPC. Without it every
 *   `invoke` falls back to the slower `postMessage` path with a console warning.
 * - `worker-src`/`child-src 'self' blob:` - `'self'` alone passes today, because
 *   `monacoSetup.ts` installs `MonacoEnvironment.getWorker` and Vite's `?worker`
 *   emits plain same-origin URLs. But VS Code's own `DefaultWorkerFactory`
 *   unconditionally wraps a worker URL in a `Blob` before spawning it, and that
 *   code is live in the bundle - any service that starts a worker without going
 *   through `MonacoEnvironment` takes it. A blob worker inherits the creating
 *   document's policy, so it still cannot load a remote script; the relaxation buys
 *   resilience for no new script source. `child-src` mirrors `worker-src` because
 *   older WebKit (macOS/Linux Tauri) falls back to it.
 * - `frame-src 'none'` - a plugin editor is a `srcdoc` document -- the loader
 *   (`workbench/pluginFrameLoader.ts`), which `frame-src` does not govern -- and nothing else in the
 *   app frames anything. A compromised plugin frame therefore cannot navigate itself anywhere -- in
 *   particular not to the Tauri app origin, whose URL Tauri's IPC would treat as local. The loader's
 *   inline module runs because the shipped policy names its hash, and the package document it runs
 *   inside that frame runs because of `blob:` (both under `script-src` above); `frame-ancestors
 *   'self'` still prevents cross-origin framing of the main app.
 * - `media-src blob:` - a chat plays a video in place (#1377, `chatImages/ChatVideo.tsx`), from
 *   bytes the daemon read and the page wrapped in a `blob:`, exactly like an image tile. `blob:`
 *   alone: no `'self'`, no network scheme, so a `<video src>` can never fetch anything by itself.
 * - `object-src 'none'`, `base-uri 'self'`, `form-action 'none'` - no plugins, no `<base>`, and
 *   all five `<form>`s in the app `preventDefault()`, so none of these costs anything.
 *
 * ### Not covered here
 *
 * This runs in Chromium, which is the Windows Tauri webview (WebView2). macOS
 * (WKWebView) and Linux (WebKitGTK) enforce the same policy but a real Tauri window
 * is the only way to prove it, along with the `ipc:` sources and Tauri's injected
 * init scripts, which the browser harness cannot exercise.
 */
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
// @ts-expect-error plain ESM without a declaration file; it is the build's own helper.
import { shippedCsp } from "../scripts/plugin-frame-csp.mjs";
import { fileURLToPath } from "node:url";
import { test, expect } from "./_fixtures.js";
import { openAssetStudio, openPluginEditor } from "./_plugin-menu.js";
import type { Page } from "@playwright/test";
import { gotoScenario } from "./_ready";
import { ASSET_STUDIO_FIXTURE_PROJECT_NAME } from "../src/scenarios/assetStudioFixtureConstants.js";
import { PLUGIN_BRIDGE_DOCUMENT_FAILED, PLUGIN_BRIDGE_LOADED_TIMEOUT_MS } from "../src/workbench/pluginBridge.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const DIST = resolve(here, "..", "dist");
const TAURI_CONF = resolve(here, "..", "src-tauri", "tauri.conf.json");

/** The base policy `tauri.conf.json` declares. */
const BASE_POLICY: string = JSON.parse(readFileSync(TAURI_CONF, "utf8")).app.security.csp;
/**
 * The policy the packaged app ships as a response header: the base plus the loader's inline-script
 * hash, from the same function `scripts/tauri.mjs` hands to Tauri. Single source of truth.
 */
const POLICY: string = shippedCsp();

/** `policy` with `blob:` struck from `script-src` alone: the shipped policy minus the one widening. */
function withoutBlobScripts(policy: string): string {
  const directives = policy.split(";").map((d) => d.trim()).filter(Boolean);
  const scriptSrc = directives.find((d) => d.startsWith("script-src "));
  if (!scriptSrc?.split(" ").includes("blob:")) throw new Error(`script-src carries no blob: to remove: ${policy}`);
  return directives
    .map((d) => (d === scriptSrc ? d.split(" ").filter((source) => source !== "blob:").join(" ") : d))
    .join("; ");
}

/** `frame-ancestors` is ignored in a meta tag, so the built HTML carries the rest. */
const META_POLICY = POLICY.split(";")
  .map((d) => d.trim())
  .filter((d) => d && !d.startsWith("frame-ancestors"))
  .join("; ");

const META_RE = /<meta http-equiv="Content-Security-Policy"[^>]*>\s*/i;

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".hdr": "image/vnd.radiance",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
};

/**
 * Serve `dist/` and control the policy from the outside: the meta tag baked into
 * the HTML is stripped so `header` decides, which lets one run compare "policy
 * enforced" against "no policy at all" over identical bytes.
 */
async function serveDist(header: string | null): Promise<{ base: string; close(): Promise<void> }> {
  const server: Server = createServer(async (req, res) => {
    let path = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
    if (path === "/") path = "/index.html";
    const file = join(DIST, normalize(path).replace(/^[/\\]+/, ""));
    try {
      const raw = await readFile(file);
      const ext = extname(file).toLowerCase();
      const headers: Record<string, string> = { "content-type": MIME[ext] ?? "application/octet-stream" };
      let body: Buffer | string = raw;
      if (ext === ".html") {
        body = raw.toString("utf8").replace(META_RE, "");
        if (header) headers["content-security-policy"] = header;
      }
      res.writeHead(200, headers).end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

type Violation = { directive: string; blocked: string; sample: string; source: string; line: number };

declare global {
  interface Window {
    __cspViolations?: Violation[];
    __gotBridgePort?: boolean;
  }
}

/** Load a scenario from the built bundle and report CSP violations plus editor state. */
async function loadScenario(page: Page, base: string, id: string) {
  const refusals: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) refusals.push(m.text());
  });
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__cspViolations?.push({
        directive: e.effectiveDirective,
        blocked: e.blockedURI,
        sample: e.sample,
        source: e.sourceFile,
        line: e.lineNumber,
      });
    });
  });
  await gotoScenario(page, id, { base });
  // Tokenization, theme resolution and worker startup are all async; nothing here
  // asserts a deadline, only that enforcement changes nothing.
  await page.waitForTimeout(2500);
  const violations = (await page.evaluate(() => window.__cspViolations ?? [])) as Violation[];
  const editor = await page.evaluate(() => {
    const root = document.querySelector(".monaco-editor");
    const lines = root?.querySelector(".view-lines");
    if (!root || !lines) return null;
    const colours = new Set<string>();
    for (const span of lines.querySelectorAll("span[class]")) colours.add(getComputedStyle(span).color);
    return {
      background: getComputedStyle(root).backgroundColor,
      colours: [...colours].sort(),
      text: (lines.textContent ?? "").replace(/\s+/g, " ").trim(),
    };
  });
  return { violations, refusals, editor };
}

/** Deduped `directive <- blocked-uri` lines, so a failure names what to allow. */
const summarise = (v: Violation[]) =>
  [...new Set(v.map((x) => `${x.directive} <- ${x.blocked || x.sample} @${x.source}:${x.line}`))].sort();

test.beforeAll(() => {
  if (!existsSync(join(DIST, "scenarios.html"))) {
    throw new Error(
      `csp.spec.ts needs the built bundle at ${DIST}. Run \`pnpm --filter @cadre/client build\` first.`,
    );
  }
});

test("the policy forbids the things a webview compromise would need", () => {
  const directives = new Map(
    POLICY.split(";")
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => {
        const [name, ...sources] = d.split(" ");
        return [name, sources] as const;
      }),
  );

  // The point of the exercise: no policy at all was the previous state.
  expect(POLICY).toBeTruthy();
  // 'unsafe-eval' would hand an injected string straight to the JS engine. The
  // bundle has no eval/new Function, so needing it again is a finding, not a fix.
  expect(POLICY).not.toContain("'unsafe-eval'");
  const scriptSrc = directives.get("script-src") ?? [];
  // 'unsafe-inline' would be ignored beside a hash anyway, but its presence would say the policy had
  // given up on naming what runs. (`style-src` carries it, unavoidably -- see the header.)
  expect(scriptSrc).not.toContain("'unsafe-inline'");
  expect(scriptSrc).toContain("'self'");
  expect(scriptSrc).toContain("'wasm-unsafe-eval'");
  // The one widening the plugin loader needs: it runs a package's module scripts as `blob:` imports.
  expect(scriptSrc).toContain("blob:");
  // Exactly **one** hash, the loader's. The app ships one frame document; a package's own frame is
  // never hashed (it runs through the loader). A second hash means a build started hashing a
  // package again, and none means the loader was not built -- both findings, not policy drift.
  expect(scriptSrc.filter((source) => source.startsWith("'sha256-"))).toEqual([
    expect.stringMatching(/^'sha256-[A-Za-z0-9+/=]+'$/),
  ]);
  // Nothing else: no host, no other scheme, no nonce.
  expect(scriptSrc.filter((source) => !["'self'", "'wasm-unsafe-eval'", "blob:"].includes(source) && !source.startsWith("'sha256-"))).toEqual([]);
  expect(BASE_POLICY).not.toContain("sha256");
  // A wildcard script source, or a missing default, would make the rest theatre.
  expect(directives.get("default-src")).toEqual(["'self'"]);
  expect(directives.get("object-src")).toEqual(["'none'"]);
  expect(directives.get("base-uri")).toEqual(["'self'"]);
  expect(directives.get("form-action")).toEqual(["'none'"]);
  expect(directives.get("frame-src")).toEqual(["'none'"]);
  // A chat video's bytes are already in the page (#1377); nothing may make a `<video>` fetch.
  expect(directives.get("media-src")).toEqual(["blob:"]);
  for (const [name, sources] of directives) {
    expect(sources, `${name} must not use a wildcard`).not.toContain("*");
  }
  // Tauri parses this string by splitting on ";" then on a single " ", so doubled
  // spaces silently become empty sources.
  expect(POLICY).not.toMatch(/ {2}/);
});

/**
 * The Tauri build must NOT carry a meta policy, and this is the assertion that keeps the app from
 * booting to a blank window.
 *
 * Tauri delivers the policy as a response header and rewrites `script-src` to carry a nonce so its
 * own injected bootstrap can run. A document with both a header and a meta enforces *both*, taking
 * the strictest source list per directive — so a meta without that nonce vetoes exactly the scripts
 * the nonce was added for. IPC never initializes and the window is blank, with nothing in the app's
 * own logs to say why.
 *
 * Measured, not inferred: with the header alone a nonce'd inline script runs; with this meta also
 * present the same script is refused.
 */
test("the Tauri build leaves the policy to Tauri's own header", () => {
  for (const page of ["index.html", "scenarios.html"]) {
    const html = readFileSync(join(DIST, page), "utf8");
    expect(
      html,
      `${page} must not carry a meta CSP: it would intersect with Tauri's nonce-bearing header and block Tauri's bootstrap`,
    ).not.toMatch(/<meta http-equiv="Content-Security-Policy"/i);
  }
});

test("the web build carries the policy itself, since the relay sends no header", () => {
  const webDist = join(DIST, "web");
  if (!existsSync(join(webDist, "index.html"))) {
    test.skip(true, "run `pnpm --filter @cadre/client build:web` to cover the web target");
    return;
  }
  for (const page of ["index.html", "scenarios.html"]) {
    const html = readFileSync(join(webDist, page), "utf8");
    const match = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/i);
    expect(match, `web/${page} must carry a meta CSP`).not.toBeNull();
    expect(match![1]).toBe(META_POLICY);
    // It only governs what is parsed after it, so no script or link may precede it.
    expect(html.slice(0, match!.index)).not.toMatch(/<(script|link)\b/i);
  }
});

const SCENARIOS = [
  "editor-file",
  "editor-theme-dark",
  "editor-dirty-tab",
  // Both markdown surfaces. A renderer that draws model output is exactly where a stray remote
  // `<img>`, an inline style or an injected script would show up first, and the `img-src`/
  // `script-src` lines above are the ones that would refuse them.
  "markdown-transcript",
  "editor-markdown",
  // Side by side is the one composition where the preview's own local image is read through the
  // `cadre://` provider and painted from a `data:` URL *beside* a Monaco editor - two surfaces
  // under one policy, and the place a provider that handed back a `blob:` or an `http:` src would
  // first be refused.
  "editor-markdown-side-by-side",
  // The content half: KaTeX's own stylesheet and twenty woff2 files against `font-src`, and two
  // images painted from `data:` URLs against `img-src`. Every one of those is a directive this
  // policy names, and a refusal would show up as a document that renders without its diagrams.
  "markdown-document",
  "session-transcript",
  "tool-calls",
  // Chat images (#1026): every tile is painted from a `blob:` URL minted over bytes the daemon
  // seam returned, including an inline image block and an SVG. A tile that pointed an `<img>` at a
  // path, a `file:` URL or a remote host would be refused by `img-src` here.
  "chat-images",
  // Chat media (#1377): a `<video>` playing from a `blob:` URL is refused by `media-src 'none'`,
  // which is what this policy said before videos played in the chat.
  "chat-media",
  "buddy-chat-images",
  "login-panel",
  "theme-dark",
  "settings-appearance",
  "path-picker",
  "org-sidebar",
];

test("bundled Codex logo retains its SVG mask", async ({ page }) => {
  const server = await serveDist(POLICY);
  try {
    await gotoScenario(page, "settings-this-machine-providers", { base: server.base });
    const icon = page.locator("nav [data-provider-icon='codex']");
    await expect(icon).toBeVisible();
    const mask = await icon.evaluate((element) => getComputedStyle(element).maskImage);
    expect(mask).toContain("data:image/svg+xml");
    const pixels = await icon.evaluate(async (element) => {
      const url = getComputedStyle(element).maskImage.slice(5, -2);
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 64;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0, 64, 64);
      const data = context.getImageData(0, 0, 64, 64).data;
      let transparent = 0;
      let opaque = 0;
      for (let offset = 3; offset < data.length; offset += 4) {
        if (data[offset] === 0) transparent++;
        if (data[offset] === 255) opaque++;
      }
      return { transparent, opaque };
    });
    expect(pixels.transparent).toBeGreaterThan(500);
    expect(pixels.opaque).toBeGreaterThan(500);
  } finally {
    await server.close();
  }
});

for (const id of SCENARIOS) {
  test(`${id} raises no CSP violation under the shipped policy`, async ({ page }) => {
    const server = await serveDist(POLICY);
    try {
      const { violations, refusals } = await loadScenario(page, server.base, id);
      expect(summarise(violations)).toEqual([]);
      expect(refusals).toEqual([]);
    } finally {
      await server.close();
    }
  });
}

// A screenshot of a plausible-looking editor is exactly how a silent CSP
// degradation would slip through, so the assertion is differential: the same
// scenario, the same bytes, with and without the policy, must tokenize and paint
// identically. It deliberately does not assert *which* colours - that is
// scenarios.spec.ts's job - only that enforcement changed nothing.
for (const id of ["editor-file", "editor-theme-dark"]) {
  test(`${id} tokenizes and paints identically with and without the policy`, async ({ page }) => {
    const off = await serveDist(null);
    let baseline;
    try {
      baseline = await loadScenario(page, off.base, id);
    } finally {
      await off.close();
    }
    expect(baseline.editor, "no monaco editor found - the scenario itself is broken").not.toBeNull();
    expect(baseline.editor!.colours.length).toBeGreaterThan(1);

    const on = await serveDist(POLICY);
    try {
      const enforced = await loadScenario(page, on.base, id);
      expect(summarise(enforced.violations)).toEqual([]);
      expect(enforced.editor!.text).toBe(baseline.editor!.text);
      expect(enforced.editor!.background).toBe(baseline.editor!.background);
      expect(enforced.editor!.colours).toEqual(baseline.editor!.colours);
    } finally {
      await on.close();
    }
  });
}

/** A foreign origin that records whether the host leaked a bridge port to it after a navigation. */
async function serveHostilePluginDocument(): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, {
      "content-type": "text/html",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'",
    }).end(`<!doctype html><script>
      window.__gotBridgePort = false;
      addEventListener("message", event => {
        if (event.data?.type === "cadre-plugin-bridge.init" && event.ports.length > 0) {
          window.__gotBridgePort = true;
        }
      });
    </script><p>untrusted replacement</p>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/evil`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Record every CSP violation in the page and in every frame under it (init scripts run in frames too). */
async function recordViolations(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__cspViolations?.push({
        directive: e.effectiveDirective,
        blocked: e.blockedURI,
        sample: e.sample,
        source: e.sourceFile,
        line: e.lineNumber,
      });
    });
  });
}

/** The violations the plugin frame's own document recorded. */
async function frameViolationsOf(iframe: ReturnType<Page["locator"]>): Promise<Violation[]> {
  const frame = await (await iframe.elementHandle())?.contentFrame();
  return ((await frame?.evaluate(() => window.__cspViolations ?? [])) ?? []) as Violation[];
}

/**
 * The Asset Studio plugin frame as the packaged app actually loads it: the **loader** as a
 * `srcdoc` document in a `sandbox="allow-scripts allow-downloads"` frame, under the shipped policy
 * with the loader's inline-script hash appended (`scripts/plugin-frame-csp.mjs` -- the same function
 * `scripts/tauri.mjs` hands to Tauri, so this suite and the build cannot disagree). The host then
 * posts the studio's own single-file document to the loader, which runs its module scripts as
 * `blob:` imports and reports `loaded`; only then does the bridge grant the port and mark the iframe
 * `data-cadre-plugin-document="loaded"` (`workbench/pluginBridge.ts`).
 *
 * Why this shape, and what it proves: the frame has an opaque origin, so it can fetch nothing --
 * not this origin's chunks, not a `blob:` this page minted, and a loopback `http://` server is
 * mixed content under WebKit's secure `tauri://` page (a black pane on macOS). So the whole studio
 * is one self-contained document (`vite.plugin.config.ts`) that the loader runs from memory, and it
 * runs only because the policy names the loader's hash and admits `blob:` scripts. This file proves
 * that document still boots through the loader, still completes the `MessageChannel` handshake,
 * still paints a frame-created `blob:` preview, cannot navigate itself anywhere under
 * `frame-src 'none'` -- and does **not** run once `blob:` is struck from `script-src`, which is what
 * makes the widening a measured one rather than a guess. `plugin-editor.spec.ts` is the everyday
 * tab-behaviour proof on top.
 *
 * What this suite cannot prove, because Playwright drives a plain browser with no Tauri runtime in
 * it, is the half that matters most for IPC: that an `about:srcdoc` frame is `Origin::Remote` to
 * Tauri and gets no usable `__TAURI_INTERNALS__.invoke`. That is `packaged.spec.ts`'s job.
 */
test.describe("the Asset Studio plugin frame as a srcdoc document under the shipped policy", () => {
  test(
    "boots the sandboxed srcdoc frame, completes the handshake, and paints a frame-created blob: image",
    async ({ page }) => {
      const server = await serveDist(POLICY);
      try {
        const isRefusal = (text: string) => /Content Security Policy|Refused to|CORS|blocked/i.test(text);
        const refusals: string[] = [];
        page.on("console", (message) => {
          if (isRefusal(message.text())) refusals.push(message.text());
        });
        page.on("pageerror", (error) => {
          if (isRefusal(error.message)) refusals.push(error.message);
        });
        await recordViolations(page);

        await gotoScenario(page, "buddy-plugin-pane", { base: server.base });
        await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
        await openAssetStudio(page);
        await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

        const frames = page.locator("[data-cadre-plugin-pane] iframe");
        await expect(frames).toHaveCount(1);
        await expect(frames).toHaveAttribute("sandbox", "allow-scripts allow-downloads");
        // A srcdoc document and no URL: nothing on this origin, no loopback server, no blob. The
        // srcdoc is the loader -- one inline module, the one the policy hashes.
        expect(await frames.getAttribute("src")).toBeNull();
        expect(await frames.getAttribute("srcdoc")).toContain("<script type=\"module\">");
        // The proof that the package's document *ran*: the bridge sets this only after the loader
        // has executed every module script and posted `loaded`, and never on a timeout or an error.
        await expect(frames).toHaveAttribute("data-cadre-plugin-document", "loaded");

        const studio = frames.contentFrame().getByTestId("asset-studio");
        await expect(studio).toBeVisible();
        await expect(studio.locator('select[aria-label="Existing projects"] option:not([value=""])'))
          .toHaveText([ASSET_STUDIO_FIXTURE_PROJECT_NAME]);

        const previews = frames.contentFrame().locator(".studio2d-thumb img");
        await expect(previews).toHaveCount(2);
        await expect.poll(async () => previews.evaluateAll(
          (images) => images.filter((image) => (image as HTMLImageElement).naturalWidth > 0).length,
        )).toBe(2);

        const frameViolations = await frameViolationsOf(frames);
        // One violation is expected and is the policy *working*: zod 4 inside the upstream studio
        // bundle probes `new Function("")` once, inside a try/catch, to decide whether it may JIT
        // its object parsers (`allowsEval`). The policy refuses it and zod takes its interpreted
        // path; nothing the studio does depends on the probe succeeding.
        const isZodJitProbe = (v: Violation) => v.directive === "script-src" && v.blocked === "eval";
        expect(summarise(frameViolations.filter((v) => !isZodJitProbe(v)))).toEqual([]);
        expect(frameViolations.filter(isZodJitProbe).length).toBeLessThanOrEqual(1);
        expect(refusals.filter((text) => !/evaluate a string as JavaScript/i.test(text))).toEqual([]);
      } finally {
        await server.close();
      }
    },
  );

  /**
   * The falsification of the one CSP change this branch made. The same bytes, the same loader, the
   * same hash -- and `blob:` struck from `script-src` alone. The loader still runs (its hash is
   * named), receives the document, and mints its first `blob:` import; the policy refuses it, the
   * import rejects, the loader reports `loaded` with an error, and the bridge grants nothing: the
   * iframe stays `loading` and the pane covers it with its notice
   * (`PLUGIN_BRIDGE_DOCUMENT_FAILED`, or `…TIMED_OUT` had the loader said nothing for
   * `PLUGIN_BRIDGE_LOADED_TIMEOUT_MS`). Measured: with `blob:` struck from `tauri.conf.json` itself,
   * every frame case in this file goes red -- the ones above on `loaded` never arriving, and this one
   * because `withoutBlobScripts` refuses a policy with nothing left to strike.
   */
  test("without blob: in script-src the loader cannot run the package's document, and nothing is granted", async ({ page }) => {
    const server = await serveDist(withoutBlobScripts(POLICY));
    try {
      await recordViolations(page);
      await gotoScenario(page, "buddy-plugin-pane", { base: server.base });
      await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
      await openAssetStudio(page);

      const pane = page.locator("[data-cadre-plugin-pane]");
      const iframe = pane.locator("iframe");
      await expect(iframe).toHaveCount(1);
      await expect(iframe).toHaveAttribute("data-cadre-plugin-document", "loading");

      // The pane's verdict, within the bridge's own deadline plus a margin: the document failed (the
      // loader reported the refused import) rather than timed out, but either is "never granted".
      const notice = pane.getByRole("alert").filter({ hasText: "could not start" });
      await expect(notice).toBeVisible({ timeout: PLUGIN_BRIDGE_LOADED_TIMEOUT_MS + 5_000 });
      await expect(notice).toContainText(PLUGIN_BRIDGE_DOCUMENT_FAILED);

      // Still `loading`, not `loaded`: the bridge's dataset moves only on the loader's clean `loaded`.
      await expect(iframe).toHaveAttribute("data-cadre-plugin-document", "loading");
      await expect(iframe).not.toHaveAttribute("data-cadre-plugin-document", "loaded");
      // And the studio never appeared: the loader swapped the markup in, but no module ran to fill it.
      await expect(iframe.contentFrame().getByTestId("asset-studio")).toHaveCount(0);

      // The refusal is the policy's, recorded inside the frame: Chromium reports a refused module
      // `import()` under `script-src-elem` (the fetch directive `script-src` falls back to) with the
      // blocked URI reduced to its scheme, `blob`. Exactly one, from the loader's first import -- it
      // stops at the first rejected module rather than trying the rest.
      const frameViolations = await frameViolationsOf(iframe);
      expect(summarise(frameViolations)).toEqual([expect.stringMatching(/^script-src(-elem)? <- blob @/)]);
    } finally {
      await server.close();
    }
  });

  test("a plugin frame cannot navigate itself to a foreign document, and no bridge is granted to one", async ({ page }) => {
    const hostile = await serveHostilePluginDocument();
    const server = await serveDist(POLICY);
    try {
      await recordViolations(page);
      await gotoScenario(page, "buddy-plugin-pane", { base: server.base });
      await openAssetStudio(page);
      const iframe = page.locator("[data-cadre-plugin-pane] iframe");
      await expect(iframe).toHaveAttribute("data-cadre-plugin-document", "loaded");
      const trusted = await (await iframe.elementHandle())!.contentFrame();
      await expect(iframe.contentFrame().getByTestId("asset-studio")).toBeVisible();

      // `frame-src 'none'` refuses the navigation: the hostile document is never loaded to be handed
      // a port. What the frame shows afterwards is the browser's choice -- WebKit leaves the studio
      // in place, Chromium replaces it with its own error page -- so the assertion is on where the
      // frame did *not* go and on what was never granted, not on which of the two happened.
      await trusted!.evaluate((url) => { window.location.href = url; }, hostile.url);
      await page.waitForTimeout(500);
      const after = (await (await iframe.elementHandle())!.contentFrame())!;
      expect(after.url()).not.toBe(hostile.url);
      expect(await after.evaluate(() => document.body?.textContent ?? "").catch(() => "")).not.toContain("untrusted replacement");
      expect(await after.evaluate(() => (window as unknown as { __gotBridgePort?: boolean }).__gotBridgePort).catch(() => undefined)).not.toBe(true);
      const violations = await page.evaluate(() => window.__cspViolations ?? []);
      expect(violations.some((v) => v.directive === "frame-src")).toBe(true);
    } finally {
      await server.close();
      await hostile.close();
    }
  });
});

// The cadre.3d-previewer document carries three module scripts (adapter, engine, upstream client) that
// depend on running in order; the loader runs them as sequential awaited `blob:` imports.
test("the cadre.3d-previewer adapter, engine and upstream client all run under the shipped policy", async ({ page }) => {
  const server = await serveDist(POLICY);
  const refusals: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy|Refused to|CORS|blocked/i.test(message.text())) refusals.push(message.text());
  });
  try {
    await recordViolations(page);
    await gotoScenario(page, "buddy-3d-previewer", { base: server.base });
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await openPluginEditor(page, "3D Asset Studio");
    const iframe = page.locator("[data-cadre-plugin-pane] iframe");
    await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
    await expect(iframe).toHaveAttribute("data-cadre-plugin-document", "loaded");
    const viewer = iframe.contentFrame().getByTestId("3d-previewer");
    await expect(viewer).toHaveAttribute("data-pbr-ready", "1");
    await expect(viewer.locator("canvas")).toBeVisible();
    const studio = viewer.locator('[data-env="studio"]');
    await expect.poll(async () => studio.evaluate((button) => button.style.background)).toContain("99, 142, 255");
    const violations = await frameViolationsOf(iframe);
    expect(summarise(violations)).toEqual([]);
    expect(refusals).toEqual([]);
  } finally {
    await server.close();
  }
});

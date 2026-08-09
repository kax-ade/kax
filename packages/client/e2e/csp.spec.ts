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
 * - `script-src 'self' 'wasm-unsafe-eval'` - `'wasm-unsafe-eval'` is **required**:
 *   `vscode-oniguruma` compiles `onig.wasm` on the main thread for TextMate
 *   grammars, and without it every buffer renders in one colour. `'unsafe-eval'`
 *   is **not** needed - there is no `eval` or `new Function` in the bundle.
 * - `style-src 'self' 'unsafe-inline'` - unavoidable. VS Code's theme and layout
 *   services inject `<style>` elements at runtime (`style-src-elem`) and set
 *   `style="..."` attributes (`style-src-attr`). Neither can carry a nonce, because
 *   neither goes through our HTML.
 * - `img-src 'self' data:` / `font-src 'self' data:` - `data:` fonts come from the
 *   `@fontsource` CSS, which inlines some faces; `data:` images are VS Code's
 *   inline SVG icons. Both are inert.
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
 * - `frame-src 'self'` and `frame-ancestors 'self'` - the bundle contains
 *   `webWorkerExtensionHostIframe.html`. The extension host is deferred today, but
 *   Tauri sends this header on *every* `.html` asset, so `frame-ancestors 'none'`
 *   would make that iframe unloadable the day it is enabled while `'self'` still
 *   blocks cross-origin framing of the relay-served web build.
 * - `media-src 'none'`, `object-src 'none'`, `base-uri 'self'`,
 *   `form-action 'none'` - no audio/video, no plugins, no `<base>`, and all five
 *   `<form>`s in the app `preventDefault()`, so none of these costs anything.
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
import { fileURLToPath } from "node:url";
import { test, expect, type Page } from "@playwright/test";

const here = fileURLToPath(new URL(".", import.meta.url));
const DIST = resolve(here, "..", "dist");
const TAURI_CONF = resolve(here, "..", "src-tauri", "tauri.conf.json");

/** The policy Tauri ships as a response header. Single source of truth. */
const POLICY: string = JSON.parse(readFileSync(TAURI_CONF, "utf8")).app.security.csp;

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
  await page.goto(`${base}/scenarios.html?scenario=${encodeURIComponent(id)}`);
  await page.waitForSelector("html[data-scenario-ready=true]");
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
  expect(directives.get("script-src")).toEqual(["'self'", "'wasm-unsafe-eval'"]);
  // A wildcard script source, or a missing default, would make the rest theatre.
  expect(directives.get("default-src")).toEqual(["'self'"]);
  expect(directives.get("object-src")).toEqual(["'none'"]);
  expect(directives.get("base-uri")).toEqual(["'self'"]);
  expect(directives.get("form-action")).toEqual(["'none'"]);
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
  "login-panel",
  "theme-dark",
  "settings-appearance",
  "path-picker",
  "org-sidebar",
];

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

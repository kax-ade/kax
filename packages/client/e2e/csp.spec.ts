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
 * - `frame-src data: http://127.0.0.1:*` - static widget fixtures are data documents and plugin
 *   editors come only from the isolated loopback server. In particular, `'self'` is absent: a
 *   compromised plugin frame must not navigate to the Tauri app origin and inherit its IPC grant.
 *   `frame-ancestors 'self'` still prevents cross-origin framing of the main app.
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
import { randomBytes } from "node:crypto";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { gotoScenario } from "./_ready";
import { ASSET_STUDIO_FIXTURE_PROJECT_NAME } from "../src/scenarios/assetStudioFixture.js";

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
  expect(directives.get("script-src")).toEqual(["'self'", "'wasm-unsafe-eval'"]);
  // A wildcard script source, or a missing default, would make the rest theatre.
  expect(directives.get("default-src")).toEqual(["'self'"]);
  expect(directives.get("object-src")).toEqual(["'none'"]);
  expect(directives.get("base-uri")).toEqual(["'self'"]);
  expect(directives.get("form-action")).toEqual(["'none'"]);
  expect(directives.get("frame-src")).toEqual(["data:", "http://127.0.0.1:*"]);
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

/**
 * A second, genuinely different-origin static server for exactly the Asset Studio bundle --
 * mirroring `packages/client/src-tauri/src/plugin_asset_server.rs`'s own contract (a strict path
 * whitelist keyed by a random nonce, `GET`/`HEAD` only, the same hardening headers) so a real
 * browser can prove the *replacement* architecture actually works, rather than the one this
 * suite used to exercise: a same-origin document with a CORS header stapled onto it by
 * `on_web_resource_request`, which is gone.
 */
async function serveIsolatedAssetStudio(): Promise<{ base: string; nonce: string; close(): Promise<void> }> {
  const builtHtml = await readFile(join(DIST, "asset-studio.html"), "utf8");
  const assetPaths = [...builtHtml.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g)].map((match) => match[1]!);
  // And, as `plugin_asset_server.rs`'s `chunk_dependency_paths` does, every chunk a chunk itself
  // imports: the upstream studio bundle is reached only through a dynamic `import()`.
  for (let i = 0; i < assetPaths.length; i += 1) {
    const path = assetPaths[i]!;
    if (!path.endsWith(".js")) continue;
    const source = await readFile(join(DIST, path), "utf8");
    for (const match of source.matchAll(/(?:import\(|from|import)\s*"\.\/([^"]+)"/g)) {
      const dependency = `/assets/${match[1]!}`;
      if (!assetPaths.includes(dependency)) assetPaths.push(dependency);
    }
  }
  const nonce = randomBytes(16).toString("hex");
  /*
   * `asset-studio.html`'s own `<script src="/assets/foo.js">` is root-absolute, and a browser
   * resolves that against the *origin's* root rather than this document's own directory -- so
   * once the document itself lives at `/<nonce>/asset-studio.html`, the unrewritten reference
   * would request `/assets/foo.js` at the server root and miss the nonce-prefixed path this
   * server actually answers. `plugin_asset_server.rs`'s `rewrite_dependency_paths` is the real
   * fix; this is that same rewrite, mirrored so this stand-in has the identical bug or none.
   */
  const studioHtml = assetPaths.reduce((html, path) => html.split(path).join(`/${nonce}${path}`), builtHtml);
  const assetPathSet = new Set(assetPaths);
  // The same policy `plugin_asset_server.rs`'s `STUDIO_CSP` sends -- this document's own,
  // independent of `tauri.conf.json`'s `app.security.csp`, since in the real app this response
  // never passes through Tauri's asset pipeline at all.
  const studioCsp =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; font-src 'self'; connect-src 'none'; object-src 'none'; " +
    "base-uri 'none'; form-action 'none'";
  const server: Server = createServer(async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end("method not allowed");
      return;
    }
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
    const prefix = `/${nonce}`;
    // Whitelist equality, exactly as the real server does: a wrong nonce, a query string or a
    // path this document never named all fall into the same 404 rather than a filesystem lookup.
    const relative = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : undefined;
    if (relative === undefined || (relative !== "/asset-studio.html" && !assetPathSet.has(relative))) {
      res.writeHead(404).end("not found");
      return;
    }
    try {
      const raw = relative === "/asset-studio.html" ? studioHtml : await readFile(join(DIST, relative));
      const ext = extname(relative).toLowerCase();
      res.writeHead(200, {
        "content-type": MIME[ext] ?? "application/octet-stream",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "access-control-allow-origin": "*",
        "content-security-policy": studioCsp,
      });
      res.end(req.method === "HEAD" ? undefined : raw);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    base: `http://127.0.0.1:${port}`,
    nonce,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** A different loopback origin that records whether the host leaked a bridge port after navigation. */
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

/**
 * The Asset Studio plugin frame, served from a genuinely different origin than the page that
 * embeds it -- the architecture `packages/client/src-tauri/src/plugin_asset_server.rs` ships for a
 * packaged build, reproduced here with `serveIsolatedAssetStudio` so a real browser can prove it.
 *
 * `plugin-editor.spec.ts` is the everyday, same-origin proof (the dev server and the web build
 * both keep serving `/asset-studio.html` same-origin, which is the "well-defined equivalent"
 * `pluginAssetOrigin.ts` documents). This file is what proves the *isolated* path -- the one a
 * packaged build actually takes -- still boots the sandboxed frame, still completes the
 * `MessageChannel` handshake and still paints a frame-created `blob:` preview, entirely across a
 * real cross-origin boundary rather than a same-origin document with a CORS header added to it.
 *
 * What this suite cannot prove, because Playwright drives a plain Chromium with no Tauri runtime
 * in it at all, is the half that actually matters for the vulnerability this replaced: that a
 * frame at this origin has no usable `__TAURI_INTERNALS__.invoke`. That is `packaged.spec.ts`'s
 * job, gated to a real Windows WebView2 window -- see the test there.
 */
test.describe("the Asset Studio plugin frame at a genuinely isolated loopback origin", () => {
  test(
    "boots the sandboxed frame cross-origin, completes the handshake, and paints a frame-created blob: image",
    async ({ page }) => {
      const isolated = await serveIsolatedAssetStudio();
      const server = await serveDist(POLICY);
      try {
        // Named rather than "no console output at all", matching `plugin-editor.spec.ts`: an
        // unrelated warning from some other part of the workbench must not fail a test that is
        // about CSP and CORS specifically.
        const isRefusal = (text: string) => /Content Security Policy|Refused to|CORS|blocked/i.test(text);
        const refusals: string[] = [];
        page.on("console", (message) => {
          if (isRefusal(message.text())) refusals.push(message.text());
        });
        page.on("pageerror", (error) => {
          if (isRefusal(error.message)) refusals.push(error.message);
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

        await gotoScenario(page, "buddy-plugin-pane", { base: server.base });
        // Forces the answer a packaged build's `cadre_plugin_asset_origin` would give once the
        // loopback server is up -- there is no Tauri runtime here to ask for it. See
        // `setPluginAssetOrigin`'s doc in `scenarios/registry.tsx`.
        await page.evaluate(
          (url) => window.__cadreWorkbench!.setPluginAssetOrigin({ kind: "isolated", url }),
          `${isolated.base}/${isolated.nonce}/asset-studio.html`,
        );
        await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
        await page.getByRole("button", { name: "Asset Studio" }).click();
        await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

        const frames = page.locator("[data-cadre-plugin-pane] iframe");
        await expect(frames).toHaveCount(1);
        await expect(frames).toHaveAttribute("sandbox", "allow-scripts allow-downloads");
        // The proof this harness exists for: the frame's document is at a different origin from
        // the host page, not a same-origin document with a CORS header stapled onto it.
        const src = await frames.getAttribute("src");
        expect(src).not.toBeNull();
        expect(new URL(src!).origin).toBe(isolated.base);
        expect(new URL(src!).origin).not.toBe(new URL(server.base).origin);

        // Module boot: the frame's ES module graph -- the built entry plus the shared vendor
        // chunk it `modulepreload`s -- had to fetch and execute under the opaque origin's
        // CORS-mode request, across a real cross-origin boundary, for the studio to complete its
        // handshake and render the project the scenario's fixture answered with.
        const studio = frames.contentFrame().getByTestId("asset-studio");
        await expect(studio).toBeVisible();
        await expect(studio.locator(".project-switcher select option"))
          .toHaveText([ASSET_STUDIO_FIXTURE_PROJECT_NAME]);

        // The frame-created blob: image. `previewObjectUrl` mints these inside the frame's own
        // opaque-origin document, under the isolated server's own `img-src ... blob:`.
        const previews = frames.contentFrame().locator(".asset-node-media img");
        await expect(previews).toHaveCount(2);
        await expect.poll(async () => previews.evaluateAll(
          (images) => images.filter((image) => (image as HTMLImageElement).naturalWidth > 0).length,
        )).toBe(2);

        // The violations recorded *inside the frame's own document*, not just the host page's --
        // a `securitypolicyviolation` for a refused `blob:` image fires there, never on `page`.
        const frameHandle = await frames.elementHandle();
        const frame = await frameHandle?.contentFrame();
        const frameViolations = (await frame?.evaluate(() => window.__cspViolations ?? [])) ?? [];
        // One violation is expected and is the policy *working*: zod 4 inside the upstream studio
        // bundle probes `new Function("")` once, inside a try/catch, to decide whether it may JIT
        // its object parsers (`allowsEval`). `script-src 'self'` refuses it and zod takes its
        // interpreted path; nothing the studio does depends on the probe succeeding.
        const isZodJitProbe = (v: Violation) => v.directive === "script-src" && v.blocked === "eval";
        expect(summarise(frameViolations.filter((v) => !isZodJitProbe(v)))).toEqual([]);
        expect(frameViolations.filter(isZodJitProbe).length).toBeLessThanOrEqual(1);
        expect(refusals.filter((text) => !/evaluate a string as JavaScript/i.test(text))).toEqual([]);
      } finally {
        await server.close();
        await isolated.close();
      }
    },
  );

  test("revokes the bridge instead of granting it to a self-navigated foreign document", async ({ page }) => {
    const isolated = await serveIsolatedAssetStudio();
    const hostile = await serveHostilePluginDocument();
    const server = await serveDist(POLICY);
    try {
      await gotoScenario(page, "buddy-plugin-pane", { base: server.base });
      await page.evaluate(
        (url) => window.__cadreWorkbench!.setPluginAssetOrigin({ kind: "isolated", url }),
        `${isolated.base}/${isolated.nonce}/asset-studio.html`,
      );
      await page.getByRole("button", { name: "Asset Studio" }).click();
      const iframe = page.locator("[data-cadre-plugin-pane] iframe");
      const trusted = await (await iframe.elementHandle())!.contentFrame();
      await expect(iframe.contentFrame().getByTestId("asset-studio")).toBeVisible();

      await trusted!.evaluate((url) => { window.location.href = url; }, hostile.url);
      await expect(iframe).toHaveAttribute("data-cadre-plugin-document", "revoked");
      await expect.poll(async () => (await (await iframe.elementHandle())!.contentFrame())!.url())
        .toBe(hostile.url);
      await page.waitForTimeout(100);
      const replacement = await (await iframe.elementHandle())!.contentFrame();
      expect(await replacement!.evaluate(() => window.__gotBridgePort)).toBe(false);
    } finally {
      await server.close();
      await hostile.close();
      await isolated.close();
    }
  });

  /**
   * The wire-level whitelist, from outside the browser entirely -- the same shape
   * `plugin_asset_server.rs`'s own Rust tests hold the real server to, checked here against its
   * Node stand-in so the two never drift into testing different contracts.
   */
  test("refuses a wrong nonce, a wrong method and an unnamed path, exactly as the real server would", async () => {
    const isolated = await serveIsolatedAssetStudio();
    try {
      const wrongNonce = await fetch(`${isolated.base}/not-the-real-nonce/asset-studio.html`);
      expect(wrongNonce.status).toBe(404);

      const wrongMethod = await fetch(`${isolated.base}/${isolated.nonce}/asset-studio.html`, { method: "POST" });
      expect(wrongMethod.status).toBe(405);

      const unnamed = await fetch(`${isolated.base}/${isolated.nonce}/assets/never-named.js`);
      expect(unnamed.status).toBe(404);

      const ok = await fetch(`${isolated.base}/${isolated.nonce}/asset-studio.html`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get("access-control-allow-origin")).toBe("*");
      expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
      expect(ok.headers.get("cache-control")).toBe("no-store");
    } finally {
      await isolated.close();
    }
  });
});

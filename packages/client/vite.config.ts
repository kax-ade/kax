import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import importMetaUrlPlugin from "@codingame/esbuild-import-meta-url-plugin";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { assetsInlineLimit, katexWoff2Only } from "./vite.katex";
import { BUILD_TARGET } from "./src/platform/supported";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

/**
 * Copy `app.security.csp` from tauri.conf.json into the built HTML as a
 * `<meta http-equiv>`.
 *
 * Tauri sends that policy as a response header for the bundled app, so the desktop
 * build is covered without this. The **web** build (`build:web`) is served by the
 * relay through `@fastify/static`, which sends no CSP header at all - a meta tag is
 * the only way to give it the same policy without editing the relay. Reading the
 * Tauri config rather than duplicating the string keeps one source of truth;
 * `e2e/csp.spec.ts` asserts the two stay equal.
 *
 * Build-only on purpose. `vite dev` (and therefore `tauri dev`) serves an inline
 * react-refresh preamble that `script-src 'self'` would block, so injecting this in
 * dev would break the dev server rather than the thing we are trying to protect.
 * The consequence is that the policy is exercised by builds and by
 * `e2e/csp.spec.ts`, not by `pnpm dev`.
 *
 * `frame-ancestors` is stripped because it is ignored in a meta tag (and logs a
 * console warning); it survives on the Tauri header, and the relay should send it
 * as a header for the web build.
 */
/**
 * Carry the policy into the **web** build, which the relay serves with no CSP header of its own.
 *
 * Registered for `--mode web` only, and that restriction is load-bearing rather than tidiness. In a
 * Tauri window the policy already arrives as a response header, and Tauri rewrites `script-src` to
 * carry a nonce so its own injected bootstrap can run. A second policy in a meta tag does not
 * replace that header — a document with both enforces *both*, and the strictest wins per directive.
 * This meta has no nonce, so it vetoes exactly the scripts Tauri added the nonce for: IPC never
 * initializes and the window comes up blank.
 *
 * Verified rather than reasoned about: with Tauri's header alone a nonce'd inline script runs, and
 * with this meta also present the same script is refused.
 */
const cspMeta: Plugin = {
  name: "csp-meta-from-tauri-conf",
  apply: "build",
  transformIndexHtml: {
    order: "post",
    handler(html) {
      const conf = JSON.parse(readFileSync(resolve(__dirname, "src-tauri/tauri.conf.json"), "utf8"));
      const csp: string | null = conf.app?.security?.csp ?? null;
      if (!csp) return html;
      const content = csp
        .split(";")
        .map((d: string) => d.trim())
        .filter((d: string) => d && !d.startsWith("frame-ancestors"))
        .join("; ");
      // A meta policy only governs resources fetched after it is parsed, so it has
      // to precede every script and link tag. It goes *after* <meta charset>
      // because that one must stay inside the document's first 1024 bytes.
      const tag = `<meta http-equiv="Content-Security-Policy" content="${content}" />`;
      const charset = html.match(/<meta\s+charset=[^>]*>/i);
      if (charset) return html.replace(charset[0], `${charset[0]}\n    ${tag}`);
      return html.replace(/<head>/i, `<head>\n    ${tag}`);
    },
  },
};

// VS Code ships CSS that its own services install at runtime, so Vite must hand
// it over as a string rather than injecting it. Prescribed by the
// monaco-vscode-api README. The early return on an existing query keeps the
// plugin from re-resolving its own "?inline" output.
const vscodeCssAsString: Plugin = {
  name: "load-vscode-css-as-string",
  enforce: "pre",
  async resolveId(source, importer, options) {
    if (source.includes("?")) return undefined;
    const resolved = await this.resolve(source, importer, options);
    if (!resolved) return undefined;
    if (/node_modules[/\\](@codingame[/\\]monaco-vscode|vscode|monaco-editor).*\.css$/.test(resolved.id)) {
      return { ...resolved, id: resolved.id + "?inline" };
    }
    return undefined;
  },
};

// @codingame/monaco-vscode-api declares both "./vscode/*.css" and "./vscode/*"
// in its exports map, and Vite 5's exports resolver lets the first shadow the
// second for any subpath merely *containing* "css": ".../browser/cssValue"
// resolves to null while an identical file named ".../browser/zzzValue"
// resolves fine. Two service overrides import cssValue, so `vite build` fails
// outright. Node's own resolver applies the patterns correctly, so hand those
// specifiers to it. Narrowed to ids containing "css" because that is the only
// extra pattern in the map, and so the workaround disappears on its own if the
// resolver is ever fixed.
const vscodeCssNamedSubpaths: Plugin = {
  name: "resolve-vscode-css-named-subpaths",
  enforce: "pre",
  resolveId(source, importer) {
    if (!importer) return undefined;
    if (!/^@codingame\/monaco-vscode-[\w-]+\/vscode\//.test(source)) return undefined;
    if (!source.includes("css")) return undefined;
    // Real stylesheets must keep going through vscodeCssAsString, which rewrites
    // them to "?inline"; short-circuiting them here would inject them instead.
    if (source.endsWith(".css")) return undefined;
    try {
      return createRequire(importer).resolve(source).replace(/\\/g, "/");
    } catch {
      return undefined;
    }
  },
};

/**
 * The product version, read from the file the Tauri bundler already stamps on the app.
 *
 * Read rather than duplicated for the same reason `cspMeta` reads its policy from there: a second
 * copy is a second thing to bump, and this number exists to be quoted in a bug report — one that
 * disagrees with the installer is worse than none. Inside a Tauri window `getAppVersion()` asks the
 * runtime instead (which returns this same value); the define is what gives the **web** build and
 * the scenario harness a real number rather than the literal string "web".
 */
function productVersion(): string {
  const conf = JSON.parse(readFileSync(resolve(__dirname, "src-tauri/tauri.conf.json"), "utf8")) as {
    version?: string;
  };
  if (conf.version === undefined) throw new Error("tauri.conf.json has no `version` to build against");
  return conf.version;
}

/**
 * The source revision this bundle is being built from — the app's half of #451.
 *
 * `productVersion()` above cannot serve: it is `tauri.conf.json`'s `version`, the same `0.1.0` in
 * every build ever made, which is exactly why the engine needed a second identity too. This is the
 * value `src/platform/buildVersion.ts` compares against the running engine's, so that an engine
 * built before a feature merged can say so instead of looking like a feature that does not exist.
 *
 * A **commit**, not the moment of the build, matching `crates/cadred/build.rs`. A build timestamp
 * would move every time the dev server restarted, and a warning keyed on it would fire with nothing
 * actually wrong — noise on the one surface whose value is that it stays quiet.
 *
 * `["", ""]` when git cannot answer (no `.git`, no `git`, a source tarball). The reader treats that
 * as "this build does not say" and stays silent, which is the same rule the engine follows.
 */
function sourceRevision(): { commit: string; committedAt: string } {
  try {
    // One invocation for both, so the two halves cannot straddle a checkout and pair one commit's
    // sha with another's date. `%cI` is strict ISO 8601 and carries the committer's own offset.
    const out = execFileSync("git", ["log", "-1", "--format=%h%n%cI"], {
      cwd: __dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const [commit = "", committedAt = ""] = out.trim().split("\n").map((line) => line.trim());
    return commit === "" || committedAt === "" ? { commit: "", committedAt: "" } : { commit, committedAt };
  } catch {
    return { commit: "", committedAt: "" };
  }
}

/**
 * The dev server's port, named once because the sign-in default below is an origin built from it.
 *
 * `tauri.conf.json`'s `devUrl` is the third copy and cannot import this, so it stays a literal;
 * `e2e/dev-gateway.test.ts` is what stops the two drifting.
 */
const DEV_PORT = 3000;

/**
 * The two Go services behind the dev gateway, overridable for a host-run stack.
 *
 * deploy/docker-compose.dev.yml publishes cadre-api on 8788 and cadre-relay on 8790. Someone
 * running `go run ./cmd/cadre-api` on the host instead (deploy/README.md, "Development") can move
 * either without editing this file.
 */
const DEV_API_ORIGIN = process.env.CADRE_DEV_API_ORIGIN ?? "http://127.0.0.1:8788";
const DEV_RELAY_ORIGIN = process.env.CADRE_DEV_RELAY_ORIGIN ?? "http://127.0.0.1:8790";

/**
 * Caddy's path split (deploy/caddy/Caddyfile), reproduced on the dev server.
 *
 * **Why this has to exist at all.** The client drives one `relayUrl` base: sign-in fetches
 * `/version` and `/auth/*`, and everything after it uses `/machines/*` and the `/relay/v1`
 * WebSocket. Those are two different binaries -- `internal/server` and `internal/relay` -- and
 * only the gateway makes them one origin. Without caddy there is no single port that answers the
 * whole flow: 8790 has no `/version` at all, and 8788 has none of the relay routes.
 *
 * **And why a port could not simply be named instead.** Neither service emits any
 * `Access-Control-*` header, deliberately -- `internal/server/server.go:76` says so, and the
 * migration spec's premise is "clients see a single origin ... no CORS". So a cross-origin fetch
 * from the app to a service port is refused by the webview before it reaches Go, which surfaces
 * as `probeRelay`'s "couldn't reach" rather than as anything naming CORS. Proxying through the
 * dev server makes every one of these requests same-origin, which is the condition the services
 * were written for.
 *
 * Regexes rather than vite's default prefix matching, because the Caddyfile's table is exact
 * unless a `/*` says otherwise -- `/invites` and `/invites/*` are listed separately there for
 * that reason -- and a prefix-matched `/org` would also swallow `/organisation-anything`.
 *
 * One key per route rather than one alternation per service, so that devGateway.test.ts can
 * decode the keys back into path sets and compare them with the Caddyfile's **in both
 * directions**. Grouped alternations make the reverse check meaningless: a stale route left
 * inside `(a|b|c)` is still matched by its siblings, so nothing fails when caddy drops it.
 */

/** Caddy's `@api` table, split by whether the entry carried a `/*`. */
const API_EXACT = ["/version", "/users", "/org", "/workspaces", "/invites"];
const API_PREFIX = ["/auth", "/workspaces", "/projects", "/checkouts", "/invites", "/enroll", "/.well-known"];

/** Caddy's `@relay` table, likewise. `/relay/v1` is exact and is handled separately: it is a socket. */
const RELAY_EXACT = ["/machines", "/ice-servers", "/archives"];
const RELAY_PREFIX = ["/machines", "/archives"];
const RELAY_WS = "/relay/v1";

const escapeForRegex = (path: string): string => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * An exact route, terminated by end-of-string **or a query string**.
 *
 * `$` alone is a real bug rather than a nicety, and it was measured: vite tests these patterns
 * against `req.url`, which still carries `?...`, while caddy's `path` matcher sees only the path.
 * So `/machines` proxied to the relay and answered 401, and `/machines?x=1` fell through to the
 * SPA and answered `200 text/html` -- JSON callers got a page. Fragments need no branch; they
 * never leave the client.
 */
const exactRoute = (path: string): string => `^${escapeForRegex(path)}(?:\\?|$)`;

/** A `/*` route: children only, which is what caddy's star matches and its bare form does not. */
const prefixRoute = (path: string): string => `^${escapeForRegex(path)}/`;

const DEV_GATEWAY_PROXY: Record<string, string> = {
  ...Object.fromEntries(API_EXACT.map((path) => [exactRoute(path), DEV_API_ORIGIN])),
  ...Object.fromEntries(API_PREFIX.map((path) => [prefixRoute(path), DEV_API_ORIGIN])),
  ...Object.fromEntries(RELAY_EXACT.map((path) => [exactRoute(path), DEV_RELAY_ORIGIN])),
  ...Object.fromEntries(RELAY_PREFIX.map((path) => [prefixRoute(path), DEV_RELAY_ORIGIN])),
};

/** The one route that is a WebSocket, and so the one that needs `ws`. */
const DEV_GATEWAY_WS = exactRoute(RELAY_WS);

/**
 * `Access-Control-Allow-Origin: *` on everything **vite itself** serves — the bundled documents,
 * modules and assets of this build.
 *
 * # Why a same-origin URL still needs CORS
 *
 * The Asset Studio frame is `sandbox="allow-scripts"` with no `allow-same-origin`, which is the
 * whole security argument in `src/workbench/pluginBundles.ts`: the document that runs the plugin's
 * code has an **opaque** origin, so it cannot reach this page's DOM, storage or Tauri globals.
 * Opaque is opaque in both directions, though. `/asset-studio.html` loads its entry point as an ES
 * module, and a module fetch is *always* CORS-mode — so the browser compares the response's
 * `Access-Control-Allow-Origin` against the requester's origin, which here is `null`. Nothing
 * matches `null` except `*`, and without it Chromium refuses the script before it parses: the frame
 * comes up blank and the pane shows no studio at all.
 *
 * The `sandbox` attribute is unchanged and so is the CSP; this is only the header that lets a
 * document this build ships be loaded by a frame this build sandboxed on purpose.
 *
 * # Why it is `server.headers` and not `server.cors`
 *
 * They land in different places, and the difference is load-bearing. Vite's cors middleware runs
 * **before** `server.proxy`, so loosening it would also stamp the header on every response
 * proxied to cadre-api and cadre-relay — two services that emit no `Access-Control-*` header
 * deliberately (`internal/server/server.go`, and DEV_GATEWAY_PROXY above). `server.headers` is
 * applied only by vite's own transform, static, public and html middleware, all of which the proxy
 * has already short-circuited past. So this reaches exactly the public bundled assets and nothing
 * that speaks to a service.
 *
 * # And why no credentials
 *
 * `*` and `Access-Control-Allow-Credentials: true` are mutually exclusive by spec, and nothing here
 * wants credentials anyway: these are public build outputs, and the frame's only channel to the
 * host is the transferred `MessagePort`. Declaring the header alone keeps the response
 * unauthenticated, which is what it already was.
 *
 * Spelled out for `preview` as well as `server`. Vite defaults `preview.headers` to `server.headers`
 * when it is unset, so this is not new behaviour there — it is a statement that `vite preview`
 * serving the built bundle must behave like the dev server, rather than an inheritance that a later
 * `preview.headers` for something else would silently drop.
 *
 * # This does not reach a real static deployment of `dist/web`
 *
 * `server.headers`/`preview.headers` are dev-tooling constructs; neither is baked into the files
 * `vite build --mode web` writes to `dist/web`; whatever actually serves that directory in
 * production has to configure this same grant itself, or the opaque-origin plugin frame fails to
 * load there exactly as it would here with this block removed. No such deployment exists in this
 * repository yet — `deploy/caddy/web.Caddyfile` serves `packages/web` (the sign-in pages only:
 * `/login`, `/register`, `/verify`, `/device`), which has no plugin editor and needs no such
 * header, and nothing else in `deploy/` or `.github/workflows/` references `dist/web` at all. The
 * production desktop path does not need this either: `plugin_asset_server.rs`'s own responses
 * always carry `Access-Control-Allow-Origin: *` for the one document and few files it serves. So
 * this grant is proven for dev and `vite preview` only (`assetHeaders.test.ts`); whoever stands up
 * a real hosting target for `dist/web` must add the equivalent header there and a test against
 * that actual server, per the isolation design's own note on this gap.
 */
const PUBLIC_ASSET_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
};

export default defineConfig(({ mode, command }) => {
  const isWeb = mode === "web";
  /**
   * `vite dev` -- and so `tauri dev`, whose `beforeDevCommand` is this same script.
   *
   * **Both halves are load-bearing, and neither alone is enough.** `command` alone would admit
   * vitest, which also serves (under mode `"test"`): the defines below apply to unit tests too --
   * buildVersion.test.ts depends on that -- and `RelayStep` preselects the official relay
   * whenever one exists, so a dev default reaching vitest would silently retarget the probe in
   * every test that types a URL instead of clicking that radio. `mode` alone would admit
   * `vite build --mode development`, which is an *artifact*, and an artifact is the one thing
   * that must never carry the loopback default -- see the define's comment.
   */
  const isDevServer = command === "serve" && mode === "development";
  // Once per config evaluation rather than once per define, so the two halves are one git call.
  const revision = sourceRevision();

  return {
    // The meta policy is for the **web** build only. See `cspMeta` for why putting it in the Tauri
    // build is not merely redundant but breaks the app outright.
    plugins: [vscodeCssNamedSubpaths, vscodeCssAsString, katexWoff2Only, react(), ...(isWeb ? [cspMeta] : [])],
    clearScreen: false,
    // VS Code's workers are ES modules. This is global, but audited: the only
    // "?worker" imports in this package are the editor ones in monacoSetup.ts.
    worker: { format: "es" },
    // The TextMate tokenizer locates its oniguruma WASM with
    // `new URL("...onig.wasm", import.meta.url)`. Once esbuild pre-bundles the
    // dependency into .vite/deps that relative URL points at nothing and the
    // fetch returns index.html, so WebAssembly.instantiate fails and the whole
    // buffer renders in one colour. This plugin rewrites those URLs to real
    // asset paths.
    // @vscode/diff is excluded because it writes `new URL("worker.js?esm",
    // import.meta.url)` with no leading "./", which the plugin resolves as a
    // bare package name and fails on. Left un-prebundled it is served from
    // node_modules, where that URL is already correct.
    optimizeDeps: {
      exclude: ["@vscode/diff"],
      esbuildOptions: { plugins: [importMetaUrlPlugin] },
    },
    // Emit an ASCII-only bundle: non-ASCII glyphs become \uXXXX escapes
    // instead of raw multibyte UTF-8.
    esbuild: { charset: "ascii" },
    define: {
      CADRE_TARGET: JSON.stringify(isWeb ? "web" : "tauri"),
      CADRE_APP_VERSION: JSON.stringify(productVersion()),
      // #451: what this bundle was built *from*, as opposed to what it is called. See
      // `sourceRevision` for why it is a commit and not a build time, and
      // `src/daemon/status.ts`'s `engineBuildSkew` for what reads it.
      CADRE_BUILD_COMMIT: JSON.stringify(revision.commit),
      CADRE_BUILD_COMMITTED_AT: JSON.stringify(revision.committedAt),
      // The relay offered as "official" on the first step of sign-in, so a first-run user
      // does not need to know a URL. A distribution sets CADRE_OFFICIAL_RELAY_URL in the build
      // environment; empty hides the option rather than pointing it at nothing -- see
      // src/platform/officialRelay.ts.
      //
      // The dev server falls back to **its own origin**, which is the dev gateway: the proxy in
      // `server.proxy` below path-splits to cadre-api and cadre-relay exactly as caddy does, so
      // this is the one address in dev that answers the whole sign-in flow *and* the relay
      // connection after it. A service port cannot be named here instead -- see
      // DEV_GATEWAY_PROXY for the two independent reasons why, one of which is that it fails as
      // "couldn't reach" rather than as anything diagnosable.
      //
      // `probeRelay` accepts cleartext to loopback and nowhere else (src/relay/version.ts), so
      // http here is not a hole. Deliberately not a fallback for builds: a release that offered a
      // button pointing at a port on the user's own machine would be worse than offering nothing.
      //
      // To point `pnpm dev` at a real deployment instead -- to exercise TLS, a reverse proxy, or
      // the enrolment flow across two machines -- set the variable, which wins in every mode
      // (asserted by officialRelay.test.ts, "is whatever the build environment names"):
      //
      //   CADRE_OFFICIAL_RELAY_URL=https://cadre.tc-imba.com pnpm --filter @cadre/client dev
      //
      // That is an override and not the default on purpose. The dev gateway is *local*; routing
      // dev sign-in through a public origin trades a free request for a round trip, and stops
      // `pnpm dev` working without a network.
      CADRE_OFFICIAL_RELAY_URL: JSON.stringify(
        process.env.CADRE_OFFICIAL_RELAY_URL ?? (isDevServer ? `http://localhost:${DEV_PORT}` : ""),
      ),
    },
    resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
    server: {
      /**
       * Bind every interface, not just loopback, so a phone or a second machine on the LAN can
       * load the app. `true` rather than "0.0.0.0" because it takes `::` as well, and the webview
       * resolves `localhost` to either.
       *
       * Two things this does *not* buy, both worth knowing before pointing another machine at it:
       * `preview.host` inherits this, so the preview server is exposed too; and the relay this
       * build offers stays `http://localhost:${DEV_PORT}` (see CADRE_OFFICIAL_RELAY_URL), which on
       * another machine means that machine's own loopback. Overriding it with a LAN address does
       * not help either -- probeRelay refuses cleartext to anything but loopback
       * (src/relay/version.ts) -- so cross-machine dev wants a `.localhost` name or TLS.
       */
      host: true,
      port: DEV_PORT,
      strictPort: true,
      // **Not** `cors: true`, and not simply omitted either -- omitting it leaves Vite's own
      // default active (`cors !== false` in its middleware setup), which runs *before*
      // `server.proxy` and would stamp `Access-Control-Allow-Origin` onto every response proxied
      // to cadre-api and cadre-relay too -- two services that emit no such header deliberately
      // (`internal/server/server.go`). Vite's default also reflects an *allowed* origin (its own
      // `localhost`/`127.0.0.1` pattern) rather than granting a mismatched one, which is exactly
      // backwards for the opaque (`null`) origin the sandboxed plugin frame requests with: the
      // pattern never matches `null`, so Vite's cors middleware sets nothing for that request, but
      // it also does not run again to fix a header a *different*, same-origin request already
      // caused it to set on the same cached transform result -- surfacing as a browser CORS error
      // naming a concrete origin the plugin frame never had a chance at. `cors: false` disables
      // that middleware outright; `headers` below is the only origin grant left, reaches only
      // vite's own static/transform middleware (which the proxy has already short-circuited past),
      // and grants the opaque-origin plugin frame exactly the public bundled assets and nothing
      // that speaks to a service. See `assetHeaders.test.ts`, which pins both halves of this.
      cors: false,
      headers: { ...PUBLIC_ASSET_HEADERS },
      watch: { ignored: ["**/src-tauri/**"] },
      /*
       * Registered for the dev server only, and harmless when the stack is down.
       *
       * A proxy entry for an origin nothing is listening on fails that one request; it does not
       * stop vite serving the app, so this costs nothing for someone working on the GUI with no
       * containers running. `changeOrigin` because both services see the Host header and the
       * relay's rate limiter keys on the forwarded address; `secure: false` is absent on purpose,
       * since these are plaintext http targets and there is no certificate to not verify.
       */
      proxy: {
        ...Object.fromEntries(
          Object.entries(DEV_GATEWAY_PROXY).map(([path, target]) => [
            path,
            { target, changeOrigin: true },
          ]),
        ),
        [DEV_GATEWAY_WS]: { target: DEV_RELAY_ORIGIN, changeOrigin: true, ws: true },
      },
    },
    // `vite preview` serves the built bundle, and the plugin frame is sandboxed there too. Stated
    // rather than left to vite's `preview.headers ?? server.headers` default -- see
    // PUBLIC_ASSET_HEADERS for why that inheritance is not something to rely on. `cors: false` for
    // the same reason as `server.cors` above: an opaque origin never matches Vite's own default
    // allowlist, so leaving its cors middleware enabled buys nothing and risks the same
    // cached-header mismatch.
    preview: {
      cors: false,
      headers: { ...PUBLIC_ASSET_HEADERS },
    },
    build: {
      assetsInlineLimit,
      /*
       * Stated rather than defaulted, because the default is *older than the compiler's*.
       *
       * Vite's `modules` floor is es2020, tsconfig.base.json has said ES2022 all along, and
       * nothing reconciled the two -- so `tsc` accepted a top-level `await` and esbuild then
       * refused to transpile it, which is a build that fails on syntax the typechecker had
       * already blessed. `main.tsx` acquired one and the packaged build has been red since.
       *
       * Only `vite build` reads this. The dev server transpiles at esnext, which is why the
       * gap survived: nothing you can see while developing depends on this line.
       *
       * **Imported rather than written here**, for the same reason the CSP and the version above
       * are read from tauri.conf.json: the browser floor and the macOS floor are one decision, and
       * a build target chosen next to the bundler is a decision made where nobody can see the
       * other half of it. src/platform/supported.ts is the whole argument, including why the
       * macOS floor is what pins `safari16`. buildTarget.test.ts still holds the invariant that
       * this never drops below the TypeScript target, and supported.test.ts holds the new one:
       * that the Safari entry never rises above what the declared minimum macOS ships.
       */
      target: [...BUILD_TARGET],
      ...(isWeb ? { outDir: "dist/web", emptyOutDir: true } : {}),
      rollupOptions: {
        input: {
          index: resolve(__dirname, "index.html"),
          scenarios: resolve(__dirname, "scenarios.html"),
          /*
           * The Asset Studio plugin frame — a real document, not a fragment of `index.html`.
           *
           * `workbench/pluginBundles.ts` points a sandboxed `iframe.src` at `/asset-studio.html`
           * and its header says why that has to be a URL this build ships rather than a manifest
           * string or an inline `srcdoc`: a `srcdoc` document's inline `<script>` is refused by
           * `script-src 'self'` in the packaged app's CSP, and a remote `entry` would be a peer
           * choosing what runs in this page. A rollup input makes it exist in the desktop bundle
           * and the web build alike, hashed and cached like any other document.
           *
           * `src/plugins/assetStudio/bundleInputs.test.ts` holds this key against the URL the
           * loader asks for, so the two cannot drift into a frame pointed at a 404.
           */
          assetStudio: resolve(__dirname, "asset-studio.html"),
        },
      },
    },
    test: {
      environment: "jsdom",
      globals: true,
      include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
      exclude: ["e2e/**", "dist/**", "node_modules/**"],
      setupFiles: ["./vitest.setup.ts"],
      environmentMatchGlobs: [["**/e2e.test.ts", "node"]],
      /**
       * Build the `cadre` binary the daemon-backed suites drive, once, before any worker starts.
       * See `src/test-support/global-setup.ts` for why this may not happen inside a test.
       */
      globalSetup: ["./src/test-support/global-setup.ts"],
      /**
       * **A test file is a process, not a thread**, and that is a containment decision.
       *
       * Seven of these files start a real daemon and open real sockets. Under the default `threads`
       * pool one leaked handle keeps the whole run's event loop alive: every test passes, and then
       * `vitest run` never returns — which on CI is a job cancelled by the workflow with its log
       * discarded rather than a failure anybody can read. A forked child is *killed* when its file is
       * done, so the worst a leak can cost is the file it happened in.
       *
       * Measured rather than assumed, because process startup per file is the obvious objection:
       * 127 files take 8.87 s under `forks` against 8.41 s under `threads` on this machine. Half a
       * second, for a suite whose subjects are processes.
       */
      pool: "forks",
      /**
       * **Fork concurrency, bounded — the fix for #382's `Test timed out in 5000ms`.**
       *
       * Vitest defaults `maxForks` to the core count, so 171 files on a 32-core box means 32 forks
       * of jsdom competing. A case whose honest cost is a second then fails not for being slow but
       * for having been descheduled, and 5s is not many multiples of a second. Measured here, with
       * 24 CPU hogs alongside to make it reproducible:
       *
       * | forks | runs | red |
       * |---|---|---|
       * | default (32) | 5 | **2** |
       * | 16 | 8 | **0** |
       *
       * **Per-file `testTimeout` was tried first and is not the fix.** Raising it on the seven files
       * holding a case over 700ms kept those seven green and moved the failure to two others -- one
       * of them `CredentialsStep.test.tsx`, whose honest cost is *below* that threshold. The stall is
       * a large multiple, not a marginal overrun, so which case loses is close to random and no list
       * derived from idle timings can be stable. That is why this is a concurrency bound and not a
       * budget: the 5s default stays a working hang-detector for every file.
       *
       * **The ceiling costs 3s idle** on this machine (12.2s -> 15.0s) and buys the stability above.
       * Eight forks was also clean under load and cost 10s (22.5s), which is too much for a suite
       * whose value is being fast enough to run without thinking about it.
       *
       * **It deliberately does not bind on a small machine.** `min(cores, 16)` is the identity on the
       * six-processor runners this project's CI uses, where the default already equals the core count
       * and there is nothing to give back. So this addresses oversubscription on developer machines;
       * a small machine that still sees timeouts is a different measurement, and the recipe is: run
       * `npx vitest run` in a loop with `node -e "while(true){}" x N` alongside, and count.
       */
      poolOptions: {
        forks: {
          minForks: 1,
          maxForks: Math.max(1, Math.min(availableParallelism(), 16)),
        },
      },
      /**
       * The teardown budget, stated rather than defaulted: 10 s is the ceiling on how long a leaked
       * handle may delay the *end* of a file before vitest gives up on it and says so.
       */
      teardownTimeout: 10_000,
    },
  };
});

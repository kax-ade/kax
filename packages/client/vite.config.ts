// @ts-expect-error plain ESM build helper shared with Tauri's CSP wrapper.
import { baseCsp, shippedCsp } from './scripts/plugin-frame-csp.mjs';
// @ts-expect-error plain ESM build helper: the package walk and the loader's output directory.
import { LOADER_DIST, listPackages, packageIconFile } from "./scripts/build-plugin-packages.mjs";
import { defineConfig, type Plugin, type UserConfig } from "vite";
import { assertDesktopDevPort } from "./scripts/desktop-dev-origin.mjs";
import react from "@vitejs/plugin-react";
import importMetaUrlPlugin from "@codingame/esbuild-import-meta-url-plugin";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { extname, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { assetsInlineLimit, katexWoff2Only } from "./vite.katex";
import { BUILD_TARGET } from "./src/platform/supported";
// @ts-expect-error plain ESM build helper: with or without plugins/ (#740), and the seam's alias.
import { absentPluginsNotice, bundledPluginsAlias, pluginsMode } from "./scripts/bundled-plugins.mjs";
// @ts-expect-error plain ESM build helper: the files a checkout without plugins/ leaves out.
import { pluginDependentPaths } from "./scripts/plugin-dependent-files.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

/**
 * `importMetaUrlPlugin`, retyped against the esbuild **vite** declares.
 *
 * Two esbuild versions are in this tree and neither is wrong: vite 5.4 pins `^0.21.3`, while
 * `@codingame/esbuild-import-meta-url-plugin` asks for `>=0.19.x` and pnpm resolved 0.28.1 for it.
 * Their `Plugin` types differ on `setup(build)`, so passing the plugin straight to
 * `optimizeDeps.esbuildOptions.plugins` does not typecheck even though the object is exactly what
 * esbuild wants at runtime -- a `{ name, setup }` pair, and it has been shipping as one.
 *
 * The cast is expressed through vite's own declared type rather than by importing a pinned esbuild,
 * so it describes the requirement rather than a version number: align the two (a vite bump, or a
 * pnpm override) and this stops being a cast that hides anything.
 *
 * **What it costs, stated because a double cast hides everything and not just the version skew.**
 * Raised in review: if this plugin's `setup` ever reaches for an esbuild 0.28-only `PluginBuild`
 * API while vite calls it with 0.21, that typechecks green here and fails — or silently does
 * nothing — inside the optimizer. Nothing in a type would catch that, and the reason it is accepted
 * rather than fixed is that both alternatives are worse trades for a type-level mismatch: pinning
 * esbuild to 0.21.5 forces a version on a package whose peer range is `>=0.19.x` and which was
 * resolved to 0.28 for a reason, and bumping vite is its own change. The failure mode to watch for
 * is a broken dev-server pre-bundle after upgrading either one, and `e2e/csp.spec.ts` exercises the
 * `import.meta.url` rewriting this plugin exists to do.
 *
 * Surfaced by putting these config files into the typecheck program at all -- `tsconfig.json`'s
 * `include` covered only `src` and `e2e`, so nothing had ever compiled this file.
 */
type OptimizeEsbuildPlugin = NonNullable<
  NonNullable<NonNullable<UserConfig["optimizeDeps"]>["esbuildOptions"]>["plugins"]
>[number];
const importMetaUrl = importMetaUrlPlugin as unknown as OptimizeEsbuildPlugin;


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
const cspMetaFrom = (policy: () => string): Plugin => ({
  name: "csp-meta-from-tauri-conf",
  apply: "build",
  transformIndexHtml: {
    order: "post",
    handler(html) {
      const csp: string = policy();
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
});
const cspMeta = cspMetaFrom(shippedCsp);
/**
 * The phone app's policy: the same `tauri.conf.json` one, without the plugin-frame hash it has no
 * frame to need. Capacitor injects its bridge natively (a WKUserScript on iOS, the JavaScript
 * interface on Android), which a page's policy does not govern, so the policy is not loosened for it.
 */
const capacitorCspMeta = cspMetaFrom(baseCsp);

/**
 * A Capacitor webview loads `index.html` from the root of `webDir`, and the phone entry is
 * `mobile.html`. Renamed in the bundle rather than kept as a second copy.
 *
 * **`enforce: "post"`, and that is load-bearing:** Vite's own `vite:build-html` adds the HTML assets
 * in *its* `generateBundle`, so a plugin running in the normal order finds nothing to rename and the
 * app ships a blank page. Failing the build when the file is missing turns that into a loud error.
 */
const mobileEntryAsIndex: Plugin = {
  name: "cadre-mobile-entry-as-index",
  apply: "build",
  enforce: "post",
  generateBundle(_options, bundle) {
    const entry = bundle["mobile.html"];
    if (entry === undefined) this.error("the capacitor build emitted no mobile.html to serve as index.html");
    entry.fileName = "index.html";
    delete bundle["mobile.html"];
    bundle["index.html"] = entry;
  },
};

/**
 * The plugin packages and the frame loader, served here in dev and emitted into `dist/` by the
 * build, **for the scenario harness only** -- the app reads a package's files from the daemon.
 *
 * `scripts/build-plugin-packages.mjs` builds each plugin into `plugins/<dir>/dist/` (manifest,
 * icon, `frame/<contribution>.html`) and the loader into `dist-plugin/`; the frames are single-file
 * documents from `vite.plugin.config.ts`, separate because a frame must be self-contained
 * (`inlineDynamicImports`, inlined CSS) where the app is chunked; see
 * `workbench/pluginFrameLoader.ts`. Missing means "run `pnpm build`" -- a frame that 404s would be
 * a black pane, so the build fails and the dev server says why.
 *
 *   /plugin-frames/plugin-frame-loader.html        dist-plugin/plugin-frame-loader.html
 *   /plugin-frames/<pluginId>/frame/<name>.html    plugins/<dir>/dist/frame/<name>.html
 *   /plugin-frames/<pluginId>/icon.svg|png         plugins/<dir>/dist/icon.svg|png
 *
 * where `<dir>` is whichever package's `dist/manifest.json` carries that id.
 */
/**
 * `"present"` or `"absent"`: whether this checkout has `plugins/` (#740). Throws -- failing the
 * config, and so every build and test -- when it is missing and the build requires it
 * (`CADRE_REQUIRE_PLUGINS=1`, or an official build). See `scripts/bundled-plugins.mjs`.
 */
const PLUGINS_MODE = pluginsMode() as "present" | "absent";
/** Without plugins/: the files that cannot compile, of which vitest runs none. */
const PLUGIN_DEPENDENT = PLUGINS_MODE === "absent" ? (pluginDependentPaths() as string[]) : [];
const PLUGIN_DEPENDENT_TESTS = PLUGIN_DEPENDENT.filter((path) => /^src\/.*\.test\.tsx?$/.test(path));

const PLUGIN_FRAME_HINT = "plugin frame not built: run `node scripts/build-plugin-packages.mjs`";
const PLUGIN_FRAME_LOADER_URL = "/plugin-frames/plugin-frame-loader.html";
type PluginPackage = { id: string; dir: string; manifest: { id: string; contributions: Array<{ kind: string; id: string; entry?: string }> } };

/** The build script's own walk over `plugins/<dir>/manifest.json`, typed for this file. */
const listPluginPackages = (): PluginPackage[] => (PLUGINS_MODE === "present" ? (listPackages as () => PluginPackage[])() : []);

/** The built package directory whose `dist/manifest.json` carries `pluginId`, if it is built. */
function builtPackageDir(pluginId: string): string | undefined {
  return listPluginPackages().map(({ dir }) => resolve(dir, "dist")).find((dist) => {
    const manifest = resolve(dist, "manifest.json");
    return existsSync(manifest) && (JSON.parse(readFileSync(manifest, "utf8")) as { id: string }).id === pluginId;
  });
}

/** The file one `/plugin-frames/…` URL names, or `undefined` for a URL this plugin does not serve. */
function pluginFrameFile(url: string): string | undefined {
  if (url === PLUGIN_FRAME_LOADER_URL) return resolve(LOADER_DIST, "plugin-frame-loader.html");
  const packaged = /^\/plugin-frames\/([a-z0-9][a-z0-9.-]*)\/(frame\/[A-Za-z0-9._-]+\.html|icon\.svg|icon\.png)$/.exec(url);
  if (packaged !== null) {
    const dist = builtPackageDir(packaged[1]!);
    return dist === undefined ? undefined : resolve(dist, packaged[2]!);
  }
  return undefined;
}

const PLUGIN_FRAME_MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };

const pluginFrames: Plugin = {
  name: "cadre-plugin-frames",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const url = (req.url ?? "").split("?")[0]!;
      if (!url.startsWith("/plugin-frames/")) return next();
      const file = pluginFrameFile(url);
      if (file === undefined || !existsSync(file)) {
        res.statusCode = 404;
        res.end(`${PLUGIN_FRAME_HINT} (${url})`);
        return;
      }
      res.setHeader("content-type", PLUGIN_FRAME_MIME[extname(file)] ?? "application/octet-stream");
      res.setHeader("cache-control", "no-store");
      res.end(readFileSync(file));
    });
  },
  generateBundle() {
    // Asset Studio's pixel engine licence ships beside its frame; a build without plugins/ (#740)
    // ships no Asset Studio and so no licence for it.
    const pixelLicence = resolve(__dirname, "../../plugins/asset-studio/pixel/LICENSE");
    if (PLUGINS_MODE === "present") {
      this.emitFile({ type: "asset", fileName: "plugin-frames/pixel-engine-LICENSE.txt", source: readFileSync(pixelLicence) });
    }
    const loader = pluginFrameFile(PLUGIN_FRAME_LOADER_URL)!;
    if (!existsSync(loader)) throw new Error(`${PLUGIN_FRAME_HINT} (${PLUGIN_FRAME_LOADER_URL})`);
    this.emitFile({ type: "asset", fileName: PLUGIN_FRAME_LOADER_URL.slice(1), source: readFileSync(loader) });
    for (const { id, dir, manifest } of listPluginPackages()) {
      const dist = resolve(dir, "dist");
      if (!existsSync(resolve(dist, "manifest.json"))) throw new Error(`${PLUGIN_FRAME_HINT} (${id})`);
      // The icon file is *discovered*, not declared: the manifest's `icon` is a glyph and a tone
      // this build draws from its own art. `packageIconFile` probes the built package the same way
      // the daemon probes what it loads, so a package with no icon file simply ships none.
      const icon = packageIconFile(dist);
      const files = ["manifest.json", ...(icon ? [icon] : [])];
      for (const contribution of manifest.contributions) {
        // Every kind that carries a frame document. A `panelSection` or a `panelView` left out
        // here would be a contribution the app mounts and the dev server cannot serve -- which is
        // the scenario harness's only stand-in for the daemon's `asset.read`. Backend `service`
        // entries (Node scripts and native binaries) are never served to the browser.
        if (
          (contribution.kind === "editor" ||
            contribution.kind === "widget" ||
            contribution.kind === "panelSection" ||
            contribution.kind === "panelView") &&
          contribution.entry !== undefined
        ) {
          files.push(contribution.entry);
        }
      }
      for (const file of files) {
        const source = resolve(dist, file);
        if (!existsSync(source)) throw new Error(`${PLUGIN_FRAME_HINT} (${id}: ${file})`);
        this.emitFile({ type: "asset", fileName: `plugin-frames/${id}/${file}`, source: readFileSync(source) });
      }
    }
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

// Resolve the evidence stylesheet before Vite applies package exports to the query suffix. The
// plugin package exports the real CSS file, while the host needs its text for a local style node.
const gamePreviewEvidenceCssAsString: Plugin = {
  name: "resolve-game-preview-evidence-css",
  enforce: "pre",
  resolveId(source, importer) {
    if (source !== "@cadre/game-preview-plugin/evidence.css?inline" || !importer) return undefined;
    const file = createRequire(importer).resolve("@cadre/game-preview-plugin/evidence.css").replace(/\\/g, "/");
    return file + "?raw";
  },
};

const gamePreviewEvidenceCssEsbuild = {
  name: "resolve-game-preview-evidence-css",
  setup(build: { onResolve(options: { filter: RegExp }, callback: (args: { path: string; importer: string }) => unknown): void; onLoad(options: { filter: RegExp; namespace: string }, callback: (args: { path: string }) => unknown): void }) {
    build.onResolve({ filter: /^@cadre\/game-preview-plugin\/evidence\.css\?inline$/ }, args => {
      const file = createRequire(args.importer).resolve("@cadre/game-preview-plugin/evidence.css");
      return { path: file, namespace: "cadre-game-preview-evidence-css" };
    });
    build.onLoad({ filter: /\.css$/, namespace: "cadre-game-preview-evidence-css" }, args => ({
      contents: readFileSync(args.path, "utf8"), loader: "text",
    }));
  },
} as unknown as OptimizeEsbuildPlugin;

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
 * Keep this in sync with Tauri's `devUrl` and the deployed relay's exact CORS allowlist.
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
const API_EXACT = ["/version", "/users", "/org", "/workspaces", "/invites", "/invitations"];
const API_PREFIX = ["/auth", "/users", "/workspaces", "/projects", "/checkouts", "/invites", "/invitations", "/enroll", "/.well-known"];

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

export default defineConfig(({ mode, command }) => {
  const isWeb = mode === "web";
  /** `vite build --mode capacitor`: the phone entry alone, for the iOS / Android app's `webDir`. */
  const isCapacitor = mode === "capacitor";
  if (PLUGINS_MODE === "absent") {
    console.log(absentPluginsNotice(
      mode === "test"
        ? `${PLUGIN_DEPENDENT_TESTS.length} plugin-dependent test files are skipped`
        : "this build ships no bundled plugins and no scenario harness",
    ));
  }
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
    // The phone app carries no plugin frames: its entry runs no plugin host.
    plugins: [
      {
        name: "cadre-desktop-dev-origin",
        apply: "serve",
        configResolved(config) {
          if (process.env.CADRE_TAURI_DEV === "1") assertDesktopDevPort(config.server.port, DEV_PORT);
        },
      },
      gamePreviewEvidenceCssAsString, vscodeCssNamedSubpaths, vscodeCssAsString, katexWoff2Only, react(),
      ...(isCapacitor ? [capacitorCspMeta, mobileEntryAsIndex] : [pluginFrames, ...(isWeb ? [cspMeta] : [])]),
    ],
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
      esbuildOptions: { plugins: [importMetaUrl, gamePreviewEvidenceCssEsbuild] },
    },
    // Emit an ASCII-only bundle: non-ASCII glyphs become \uXXXX escapes
    // instead of raw multibyte UTF-8.
    esbuild: { charset: "ascii" },
    define: {
      CADRE_TARGET: JSON.stringify(isCapacitor ? "capacitor" : isWeb ? "web" : "tauri"),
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
      //   CADRE_OFFICIAL_RELAY_URL=https://relay.example.com pnpm --filter @cadre/client dev
      //
      // That is an override and not the default on purpose. The dev gateway is *local*; routing
      // dev sign-in through a public origin trades a free request for a round trip, and stops
      // `pnpm dev` working without a network.
      CADRE_OFFICIAL_RELAY_URL: JSON.stringify(
        process.env.CADRE_OFFICIAL_RELAY_URL ?? (isDevServer ? `http://localhost:${DEV_PORT}` : ""),
      ),
    },
    resolve: {
      alias: [
        { find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) },
        // The seam to the bundled plugins: the full modules, or `.none` without plugins/ (#740).
        bundledPluginsAlias(PLUGINS_MODE),
      ],
    },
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
      ...(isCapacitor ? { outDir: "dist/capacitor", emptyOutDir: true } : {}),
      rollupOptions: {
        // The app is the phone shell and nothing else: no workbench entry, no scenario harness.
        input: isCapacitor ? { mobile: resolve(__dirname, "mobile.html") } : {
          index: resolve(__dirname, "index.html"),
          // The scenario harness is built on the bundled plugins' fixtures, so a build without
          // plugins/ (#740) leaves it out rather than failing on them.
          ...(PLUGINS_MODE === "present" ? { scenarios: resolve(__dirname, "scenarios.html") } : {}),
          // The phone app (src/mobile/): the same store and transport, no workbench.
          mobile: resolve(__dirname, "mobile.html"),
        },
      },
    },
    test: {
      environment: "jsdom",
      globals: true,
      include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
      // Without plugins/ the plugin-dependent tests are left out, and the config says how many
      // (#740). With plugins/ the list is empty and the run is unchanged.
      exclude: ["e2e/**", "dist/**", "node_modules/**", ...PLUGIN_DEPENDENT_TESTS],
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

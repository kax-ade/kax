import type { Plugin } from "esbuild";
import { defineConfig } from "tsup";

/**
 * The **packaged engine** (bundled-daemon design §6): the self-contained ESM the desktop app ships
 * as a Tauri `bundle.resources` payload and runs with system Node (D7).
 *
 * Shipping the pnpm workspace instead is not viable — 1.1 GB of `node_modules`, and symlink
 * semantics that differ per platform and per installer. So everything except the one native addon is
 * inlined.
 *
 * Three things differ from `tsup.config.ts`, and all three are load-bearing:
 *
 * 1. **`noExternal` inverts the normal rule.** The library build externalizes every dependency
 *    because a consumer resolves them from the workspace; the bundle has no workspace to resolve
 *    from, so the workspace packages *and* their runtime dependencies must be inlined.
 *
 * 2. **`@cadre/transport/webrtc-node` is kept out of the main bundle** (see the plugin below).
 *
 * 3. **`banner` gives the bundle a real `require`.** esbuild rewrites CommonJS `require()` calls it
 *    cannot resolve statically into its own `__require` helper, which in ESM output throws
 *    `Dynamic require of "…" is not supported` *unless a binding named `require` is in scope* — the
 *    helper tests `typeof require !== "undefined"` before it throws. Inlining `ws` and `chokidar`
 *    produces ~70 such call sites: Node builtins (`stream`, `events`, `crypto`, …) plus the optional
 *    native accelerators every one of those packages probes inside a `try`/`catch`
 *    (`bufferutil`, `utf-8-validate`, `fsevents`, `supports-color`).
 *    `createRequire(import.meta.url)` makes the builtins resolve and lets the optional probes fail
 *    the way their own `catch` already expects. Consequence to know about: the literal string
 *    `Dynamic require of` is present in `dist-engine/` *by design*, inside a helper that cannot
 *    reach its `throw`, which is why the §3.3 assertion is scoped to `dist/` and `dist-engine/` gets
 *    the stricter per-call-site check in `src/build-integrity.test.ts` instead.
 */

/**
 * §3.3: **`node-datachannel` must never enter a bundle.** Externalizing the addon alone is not
 * enough. `packages/cli/src/daemon.ts` reaches it through
 * `await import("@cadre/transport/webrtc-node")` inside a `try`/`catch` so that a missing binding
 * degrades to the socket.io floor (DESIGN.md §5) — but with `splitting: false` esbuild *inlines*
 * that dynamic import, and hoists its `import nodeDataChannel from "node-datachannel"` to a
 * **static top-level import of the main bundle**. The lazy, guarded load would silently become an
 * eager one, and an installation whose addon directory is missing would fail with
 * `ERR_MODULE_NOT_FOUND` before a line of CADRE code ran — the exact failure mode the try/catch
 * exists to prevent.
 *
 * So the subpath is redirected to a sibling file emitted by the second entry below. The dynamic
 * import stays dynamic, `node-datachannel` is imported only by that file, and its absence is once
 * again a caught rejection.
 */
const externalizeWebrtcEntry: Plugin = {
  name: "cadre-externalize-webrtc-node",
  setup(build) {
    build.onResolve({ filter: /^@cadre\/transport\/webrtc-node$/ }, () => ({
      path: "./webrtc-node.js",
      external: true,
    }));
  },
};

export default defineConfig({
  entry: {
    cadre: "src/bin.ts",
    "webrtc-node": "../transport/src/webrtc-node-entry.ts",
  },
  outDir: "dist-engine",
  format: ["esm"],
  platform: "node",
  target: "node22",
  clean: true,
  sourcemap: true,
  dts: false,
  splitting: false,
  shims: false,
  noExternal: [
    /^@cadre\//,
    "cadred",
    "ws",
    "socket.io-client",
    "chokidar",
    "zod",
    "@anthropic-ai/claude-agent-sdk",
    "@openai/codex-sdk",
  ],
  // The only native addon in the graph (7.7 MB installed), shipped as a directory beside the bundle
  // by `scripts/pack-engine.mjs` rather than inlined.
  external: ["node-datachannel"],
  esbuildPlugins: [externalizeWebrtcEntry],
  banner: {
    js: [
      "import { createRequire as __cadreCreateRequire } from 'node:module';",
      "const require = __cadreCreateRequire(import.meta.url);",
    ].join("\n"),
  },
});

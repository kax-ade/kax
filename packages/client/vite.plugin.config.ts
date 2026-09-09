/**
 * A plugin frame as **one self-contained HTML file** in `dist-plugin/` -- one frame per build,
 * chosen by `CADRE_PLUGIN_FRAME` (`scripts/build-plugin-frames.mjs` runs this once per frame, since
 * Rollup refuses `inlineDynamicImports` with more than one input).
 *
 * The frame is `sandbox="allow-scripts"` and loaded through `iframe.srcdoc`, so its document has an
 * opaque origin: it cannot fetch this origin's chunks (`'self'` matches nothing for an opaque origin),
 * cannot fetch a `blob:` this page minted (blob URLs are origin-bound), and a loopback `http://`
 * server is mixed content under WebKit's secure `tauri://` page. What it *can* run is an inline
 * module script whose hash the shipped CSP names -- `scripts/plugin-frame-csp.mjs` computes that
 * hash from this file's output and `scripts/tauri.mjs` hands it to Tauri. Hence one file: every
 * chunk inlined (`inlineDynamicImports`), the stylesheet inlined, every asset a `data:` URL, nothing
 * left to fetch.
 *
 * Upstream clients are side-effect scripts that register themselves through
 * `window.__ModuleLoader__` as it runs, so it cannot be bundled: inlining a dynamic `import()` of it
 * hoists it to run before the loader exists. It is appended verbatim as a second inline module
 * script, after the one that installs the loader (module scripts run in document order). A frame
 * may also name bootstrap scripts, such as PBRRender's prebuilt three.js engine, which are inserted
 * immediately before its upstream client.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin, type UserConfigFnObject } from "vite";
import base from "./vite.config";
import { frameAssembly, type FrameSpec } from "./plugin-frame-assembly";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

/**
 * Every frame this build ships -- `plugin-frames.json`, the one inventory `vite.config.ts` (serving
 * and emitting) and `scripts/build-plugin-frames.mjs` (building) read too. Keys are the document
 * names under `dist-plugin/` and `/plugin-frames/`.
 */
const PLUGIN_FRAMES = JSON.parse(readFileSync(resolve(__dirname, "plugin-frames.json"), "utf8")) as Record<string, FrameSpec>;
const FRAME = process.env.CADRE_PLUGIN_FRAME ?? "asset-studio";
const spec = PLUGIN_FRAMES[FRAME];
if (spec === undefined) throw new Error(`CADRE_PLUGIN_FRAME=${FRAME} names no plugin frame; one of: ${Object.keys(PLUGIN_FRAMES).join(", ")}`);

/** The assembly for the frame this invocation was asked to build. */
const singleFile = frameAssembly({
  frame: FRAME,
  spec,
  outDir: resolve(__dirname, "dist-plugin"),
  packageRoot: __dirname,
});

export default defineConfig(async (env) => {
  const config = await (base as UserConfigFnObject)(env);
  const rollup = config.build?.rollupOptions ?? {};
  const output = Array.isArray(rollup.output) ? {} : (rollup.output ?? {});
  return {
    ...config,
    plugins: [...(config.plugins ?? []).flat().filter((plugin) => plugin && (plugin as Plugin).name !== "cadre-plugin-frames"), singleFile],
    build: {
      ...config.build,
      outDir: "dist-plugin",
      // `build-plugin-frames.mjs` empties the directory once, before the first frame.
      emptyOutDir: false,
      cssCodeSplit: false,
      // Every asset inlined: the frame can fetch nothing, so a sprite sheet has to be a `data:` URL.
      assetsInlineLimit: 16 * 1024 * 1024,
      rollupOptions: {
        ...rollup,
        input: { [FRAME]: resolve(__dirname, spec.entry) },
        output: { ...output, inlineDynamicImports: true },
      },
    },
  };
});

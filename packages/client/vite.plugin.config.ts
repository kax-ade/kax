/**
 * A plugin frame as **one self-contained HTML file** -- one frame per build, chosen by
 * `CADRE_PLUGIN_FRAME` (`scripts/build-plugin-packages.mjs` runs this once per frame, since Rollup
 * refuses `inlineDynamicImports` with more than one input), written to
 * `CADRE_PLUGIN_FRAME_OUT/CADRE_PLUGIN_FRAME_FILE`: a package's `plugins/<dir>/dist/frame/
 * <contribution>.html`, or `dist-plugin/plugin-frame-loader.html` for the loader.
 *
 * The frame is `sandbox="allow-scripts"` and loaded through `iframe.srcdoc`, so its document has an
 * opaque origin: it cannot fetch this origin's chunks (`'self'` matches nothing for an opaque origin),
 * cannot fetch a `blob:` this page minted (blob URLs are origin-bound), and a loopback `http://`
 * server is mixed content under WebKit's secure `tauri://` page. Hence one file: every chunk inlined
 * (`inlineDynamicImports`), the stylesheet inlined, every asset a `data:` URL, nothing left to fetch.
 *
 * What the frame *can* run is an inline module script the shipped CSP admits. The **loader** is the
 * one document whose inline script the policy names by hash -- `scripts/plugin-frame-csp.mjs`
 * computes that hash from `dist-plugin/` and `scripts/tauri.mjs` hands it to Tauri. A package frame
 * is not hashed: the loader receives its document from the host and runs each of its
 * `<script type="module">`s as a `blob:` import, which the policy admits with `script-src blob:`
 * (spec 2026-09-08 §3.3). The two are built by this same config; only the destination differs.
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
import { fbxWorkerSource } from "./plugin-fbx-worker";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

/**
 * Every frame this build knows how to make -- `plugin-frames.json`, the one inventory
 * `scripts/build-plugin-packages.mjs` (building) reads too. Keys are the contribution ids; `entry`
 * is the source document and `plugin` the package it belongs to. The `loader` entry has neither a
 * plugin nor an upstream: it is the host's own document.
 */
const PLUGIN_FRAMES = JSON.parse(readFileSync(resolve(__dirname, "plugin-frames.json"), "utf8")) as Record<string, FrameSpec>;

const FRAME = process.env.CADRE_PLUGIN_FRAME ?? "plugin-frame-loader";
const spec = PLUGIN_FRAMES[FRAME];
if (spec === undefined) throw new Error(`CADRE_PLUGIN_FRAME=${FRAME} names no plugin frame; one of: ${Object.keys(PLUGIN_FRAMES).join(", ")}`);
if (spec.plugin === undefined && !spec.loader) throw new Error(`plugin frame ${FRAME} names no plugin`);
/** Where the assembled document goes; the build script points each frame at its package. */
const OUT_DIR = process.env.CADRE_PLUGIN_FRAME_OUT ?? resolve(__dirname, "dist-plugin");
const OUT_FILE = process.env.CADRE_PLUGIN_FRAME_FILE ?? `${FRAME}.html`;

/** The assembly for the frame this invocation was asked to build. */
const singleFile = frameAssembly({
  frame: FRAME,
  spec,
  outDir: OUT_DIR,
  outFile: OUT_FILE,
  packageRoot: __dirname,
});

export default defineConfig(async (env) => {
  const config = await (base as UserConfigFnObject)(env);
  const rollup = config.build?.rollupOptions ?? {};
  const output = Array.isArray(rollup.output) ? {} : (rollup.output ?? {});
  return {
    ...config,
    plugins: [...(config.plugins ?? []).flat().filter((plugin) => plugin && (plugin as Plugin).name !== "cadre-plugin-frames"),
      fbxWorkerSource(resolve(__dirname, "../../plugins/3d-previewer/fbx-converter.worker.mjs")), singleFile],
    // The app's `public/` (its favicon) is not part of a plugin package; nothing is copied.
    publicDir: false as const,
    // The FBX source plugin emits a classic script whose Blob URL the converter owns.
    // Opaque sandbox origins cannot fetch module-worker imports or separate worker chunks.
    worker: { ...config.worker, format: "iife" as const },
    build: {
      ...config.build,
      outDir: OUT_DIR,
      // `build-plugin-packages.mjs` empties each destination once, before its first frame.
      emptyOutDir: false,
      cssCodeSplit: false,
      // Every asset inlined: the frame can fetch nothing, so a sprite sheet has to be a `data:` URL.
      assetsInlineLimit: 16 * 1024 * 1024,
      // No `<link rel="modulepreload">` survives the single-file assembly (`singleFile` strips them),
      // so the polyfill that would honour them has nothing to fetch and is only bytes -- in the
      // loader, bytes inside the one script the CSP hashes.
      modulePreload: { polyfill: false },
      rollupOptions: {
        ...rollup,
        input: { [FRAME]: resolve(__dirname, spec.entry) },
        output: { ...output, inlineDynamicImports: true },
      },
    },
  };
});

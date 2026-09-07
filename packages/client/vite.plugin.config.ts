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
import { readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin, type UserConfigFnObject } from "vite";
import base from "./vite.config";
// @ts-expect-error plain ESM shared with the build scripts
import { patchUpstream } from "./scripts/plugin-frame-upstream.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

/**
 * Every frame this build knows how to make -- `plugin-frames.json`, the one inventory
 * `scripts/build-plugin-packages.mjs` (building) reads too. Keys are the contribution ids; `entry`
 * is the source document and `plugin` the package it belongs to. The `loader` entry has neither a
 * plugin nor an upstream: it is the host's own document.
 */
const PLUGIN_FRAMES = JSON.parse(readFileSync(resolve(__dirname, "plugin-frames.json"), "utf8")) as Record<string, {
  plugin?: string;
  entry: string;
  upstream?: string;
  bootstrap?: string[];
  package?: string;
  loader?: boolean;
  testOnly?: boolean;
}>;

const FRAME = process.env.CADRE_PLUGIN_FRAME ?? "plugin-frame-loader";
const spec = PLUGIN_FRAMES[FRAME];
if (spec === undefined) throw new Error(`CADRE_PLUGIN_FRAME=${FRAME} names no plugin frame; one of: ${Object.keys(PLUGIN_FRAMES).join(", ")}`);
if (spec.plugin === undefined && !spec.loader) throw new Error(`plugin frame ${FRAME} names no plugin`);
/** Where the assembled document goes; the build script points each frame at its package. */
const OUT_DIR = process.env.CADRE_PLUGIN_FRAME_OUT ?? resolve(__dirname, "dist-plugin");
const OUT_FILE = process.env.CADRE_PLUGIN_FRAME_FILE ?? `${FRAME}.html`;

const singleFile: Plugin = {
  name: "cadre-plugin-frame-single-file",
  apply: "build",
  enforce: "post",
  // After every other plugin has written its files: Vite's own import-analysis pass rewrites
  // `__VITE_PRELOAD__` in `generateBundle` *after* user plugins, so the assembly reads the finished
  // files from disk rather than the in-memory chunks.
  async closeBundle() {
    const outDir = OUT_DIR;
    const page = join(outDir, spec.entry);
    let html = await readFile(page, "utf8");
    const taken: string[] = [];
    const take = async (url: string) => {
      const file = join(outDir, url.replace(/^\//, ""));
      taken.push(file);
      return await readFile(file, "utf8");
    };
    for (const match of [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*><\/script>/g)]) {
      // `</script` inside the code would end the element early; `<\/script` is the same string to JS.
      // A function replacer: a megabyte of JS is bound to contain `$'` or `$&`, which a string
      // replacement would expand into pieces of the surrounding document.
      const code = (await take(match[1]!)).replace(/<\/script/gi, "<\\/script");
      html = html.replace(match[0], () => `<script type="module">${code}</script>`);
    }
    for (const match of [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"[^>]*>/g)]) {
      const css = await take(match[1]!);
      html = html.replace(match[0], () => `<style>${css}</style>`);
    }
    html = html.replace(/[ \t]*<link\b[^>]*\brel="modulepreload"[^>]*>\n?/g, "");
    if (spec.upstream !== undefined || spec.bootstrap !== undefined) {
      if (spec.package === undefined) throw new Error(`plugin frame ${FRAME} names an upstream script but no package to resolve it from`);
      const packageRequire = createRequire(resolve(__dirname, `node_modules/${spec.package}/package.json`));
      const bootstrapOverride = process.env.CADRE_PLUGIN_BOOTSTRAP_PATH;
      if (bootstrapOverride !== undefined && (spec.bootstrap?.length ?? 0) !== 1) {
        throw new Error("CADRE_PLUGIN_BOOTSTRAP_PATH requires a frame with exactly one bootstrap script");
      }
      const scripts = await Promise.all((spec.bootstrap ?? []).map(async (entry) => {
        const path = bootstrapOverride === undefined ? packageRequire.resolve(entry) : resolve(bootstrapOverride);
        if (bootstrapOverride !== undefined) console.log(`[cadre] ${FRAME} frame uses local bootstrap ${path}`);
        return (await readFile(path, "utf8")).replace(/<\/script/gi, "<\\/script");
      }));
      if (spec.upstream !== undefined) {
        // Counted source patches adapt APIs that cannot work in an opaque frame; a changed upstream
        // release fails the build instead of silently leaving a dead dialog or network path.
        const override = process.env.CADRE_PLUGIN_UPSTREAM_PATH;
        const upstreamPath = override === undefined ? packageRequire.resolve(spec.upstream) : resolve(override);
        if (override !== undefined) console.log(`[cadre] ${FRAME} frame uses local upstream ${upstreamPath}`);
        const upstream = patchUpstream(spec.plugin, await readFile(upstreamPath, "utf8"));
        scripts.push(upstream.replace(/<\/script/gi, "<\\/script"));
      }
      html = html.replace(/<\/script>/, () => `</script>\n${scripts.map((script) => `<script type="module">${script}</script>`).join("\n")}`);
    }
    if (/<(script|link)\b[^>]*\b(src|href)="\/assets\//.test(html)) throw new Error("plugin frame still references /assets/ after inlining");
    if (/url\((["']?)\/assets\//.test(html)) throw new Error("plugin frame still references an /assets/ file from CSS or JS after inlining");
    // Vite names the document after its source file; the shipped name is what the build script
    // asked for (the manifest's `frame/<contribution>.html`, or the loader's own name).
    await writeFile(join(outDir, OUT_FILE), html);
    if (spec.entry !== OUT_FILE) await rm(page, { force: true });
    for (const file of taken) await rm(file, { force: true });
    await rm(join(outDir, "assets"), { recursive: true, force: true });
  },
};

export default defineConfig(async (env) => {
  const config = await (base as UserConfigFnObject)(env);
  const rollup = config.build?.rollupOptions ?? {};
  const output = Array.isArray(rollup.output) ? {} : (rollup.output ?? {});
  return {
    ...config,
    // The sibling plugin checkout can preview edits without replacing the pinned release tarball.
    resolve: process.env.CADRE_ASEPRITE_SOURCE ? {
      ...config.resolve,
      alias: { ...config.resolve?.alias, "dsh-aseprite/cadre": resolve(process.env.CADRE_ASEPRITE_SOURCE) },
    } : config.resolve,
    plugins: [...(config.plugins ?? []).flat().filter((plugin) => plugin && (plugin as Plugin).name !== "cadre-plugin-frames"), singleFile],
    // The app's `public/` (its favicon) is not part of a plugin package; nothing is copied.
    publicDir: false,
    build: {
      ...config.build,
      outDir: OUT_DIR,
      // `build-plugin-packages.mjs` empties each destination once, before its first frame.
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

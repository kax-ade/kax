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
 * The upstream Asset Studio client is a side-effect script that registers itself through
 * `window.__ModuleLoader__` as it runs, so it cannot be bundled: inlining a dynamic `import()` of it
 * hoists it to run before the loader exists. It is appended verbatim as a second inline module
 * script, after the one that installs the loader (module scripts run in document order).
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
 * Every frame this build ships -- `plugin-frames.json`, the one inventory `vite.config.ts` (serving
 * and emitting) and `scripts/build-plugin-frames.mjs` (building) read too. Keys are the document
 * names under `dist-plugin/` and `/plugin-frames/`.
 */
const PLUGIN_FRAMES = JSON.parse(readFileSync(resolve(__dirname, "plugin-frames.json"), "utf8")) as Record<string, { entry: string; upstream?: string; package?: string }>;

const FRAME = process.env.CADRE_PLUGIN_FRAME ?? "asset-studio";
const spec = PLUGIN_FRAMES[FRAME];
if (spec === undefined) throw new Error(`CADRE_PLUGIN_FRAME=${FRAME} names no plugin frame; one of: ${Object.keys(PLUGIN_FRAMES).join(", ")}`);

const singleFile: Plugin = {
  name: "cadre-plugin-frame-single-file",
  apply: "build",
  enforce: "post",
  // After every other plugin has written its files: Vite's own import-analysis pass rewrites
  // `__VITE_PRELOAD__` in `generateBundle` *after* user plugins, so the assembly reads the finished
  // files from disk rather than the in-memory chunks.
  async closeBundle() {
    const outDir = resolve(__dirname, "dist-plugin");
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
    if (spec.upstream !== undefined) {
      if (spec.package === undefined) throw new Error(`plugin frame ${FRAME} names an upstream script but no package to resolve it from`);
      // Verbatim but for one patch: its `window.prompt`/`window.confirm` calls, which no sandboxed
      // frame and no wry WebKit view can answer (see `scripts/plugin-frame-upstream.mjs`). Resolved
      // from the plugin's own package, which is the one place the upstream tarball is a dependency.
      const upstream = patchUpstream(FRAME, await readFile(
        createRequire(resolve(__dirname, `node_modules/${spec.package}/package.json`)).resolve(spec.upstream),
        "utf8",
      ));
      html = html.replace(/<\/script>/, () => `</script>\n<script type="module">${upstream.replace(/<\/script/gi, "<\\/script")}</script>`);
    }
    if (/<(script|link)\b[^>]*\b(src|href)="\/assets\//.test(html)) throw new Error("plugin frame still references /assets/ after inlining");
    if (/url\((["']?)\/assets\//.test(html)) throw new Error("plugin frame still references an /assets/ file from CSS or JS after inlining");
    await writeFile(page, html);
    for (const file of taken) await rm(file, { force: true });
    await rm(join(outDir, "assets"), { recursive: true, force: true });
    await rm(join(outDir, "favicon.png"), { force: true });
  },
};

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

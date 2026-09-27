/**
 * The single-file assembly: a plugin frame's built output collapsed into **one HTML document**.
 *
 * # Why this is not in `vite.plugin.config.ts`
 *
 * It was, and that is why its failure handling went untested for as long as it was wrong. A test
 * that imported the config pulled in `vite.config` behind it, which loads esbuild -- unusable under
 * jsdom, and worse, it dragged a file the client's `tsconfig` deliberately does not cover (`include`
 * is `src` and `e2e`) into the typecheck program, surfacing unrelated pre-existing errors in it.
 *
 * So the assembly lives here, importing nothing from vite but a type. The config is left holding
 * only what it is for: which frame this invocation builds, and where.
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import type { Plugin } from "vite";
// @ts-expect-error plain ESM shared with the build scripts
import { patchUpstream } from "./scripts/plugin-frame-upstream.mjs";

/** One frame's entry in `plugin-frames.json`. */
export interface FrameSpec {
  /** The package the frame belongs to; absent only for the loader, the host's own document. */
  plugin?: string;
  entry: string;
  upstream?: string;
  bootstrap?: string[];
  package?: string;
  /** The host's own loader frame: the one document the shipped CSP names by hash. */
  loader?: boolean;
}

/** What one frame's assembly needs to know. */
export interface FrameAssembly {
  /** The frame being built, for messages. */
  frame: string;
  spec: FrameSpec;
  /** Where Vite writes this build's output. */
  outDir: string;
  /**
   * The name the assembled document is written under in `outDir`: a package's
   * `frame/<contribution>.html` basename, or the loader's own name. Vite names its output after the
   * source file, so without this the document keeps `spec.entry`'s name.
   */
  outFile?: string;
  /**
   * The directory whose `node_modules` an `upstream` or `bootstrap` entry resolves from.
   *
   * An input rather than this module's own location, so that nothing here depends on where it sits
   * or on how it was loaded. It used to read `import.meta.url`, which is not a `file:` URL under
   * vitest -- so the first attempt at testing this could not even import the module.
   */
  packageRoot: string;
}

/**
 * The single-file assembly, as a factory so that its failure handling can be tested.
 *
 * # Why `outDir` and the frame are parameters rather than the module's own constants
 *
 * They used to be read straight off module scope, which made the one interesting behaviour below
 * — what this does when the build it is assembling for **failed** — reachable only by running a
 * real `vite build` against the real `dist-plugin`. So it was never tested, and it was wrong.
 */
export function frameAssembly({ frame, spec, outDir, outFile = spec.entry, packageRoot }: FrameAssembly): Plugin {
  /*
   * Whether this build actually wrote its output — the one precondition the assembly has.
   *
   * # The bug this exists to close
   *
   * **`closeBundle` runs even when the build failed.** Vite closes the bundle in a `finally` while
   * unwinding, so on a failed build the entry document was never written, the `readFile` below threw
   * `ENOENT`, and Rollup reported *that* rejection in place of the real error. Every build failure
   * in a plugin frame — a bad import, a syntax error, a missing dependency — surfaced as
   * `ENOENT: ... dist-plugin/<frame>.html`, a complaint about a file that was never going to exist,
   * with the actual cause discarded.
   *
   * Measured rather than theorised: a stale `@cadre/protocol/dist` missing its `plugin-anchors`
   * subpath made `pnpm dev:gui` fail with that ENOENT and nothing else. The real message —
   * `Rollup failed to resolve import "@cadre/protocol/plugin-anchors"` — only appeared once a
   * placeholder document was put in place so the read could succeed.
   *
   * # Why a positive signal rather than a list of failures
   *
   * The first version of this fix recorded *failure*, from `buildEnd(error)` and `renderError`. An
   * independent review showed that enumeration is incomplete, and reading Rollup's own source
   * confirms it: `renderError` is fired from a `catch` around `renderStart`, `generateChunks` and
   * `renderChunks` only. A throw from another plugin's `generateBundle`, a failed write to disk, or a
   * rejected `writeBundle` all reach `closeBundle` with neither hook having fired — so the masking
   * would have been narrowed rather than removed.
   *
   * `writeBundle` runs after Rollup has written the files and before `closeBundle`, so "it fired" is
   * exactly the precondition, and any failure anywhere before that point means it did not. One fact
   * to check instead of a list of ways to fail, and the list cannot go stale.
   */
  let wroteOutput = false;

  return {
    name: "cadre-plugin-frame-single-file",
    apply: "build",
    enforce: "post",
    /*
     * A build that does not write cannot be assembled, so refuse the configuration rather than
     * skip silently.
     *
     * `write: false` makes Rollup generate without touching disk, and `writeBundle` does not fire
     * for it — so the guard in `closeBundle` would return quietly and the frame would be *used*
     * with its scripts still external. That is the mirror of the bug this change is about: nothing
     * said at build time, and a frame that can fetch nothing failing inside its sandboxed iframe at
     * runtime. Raised in a second review pass.
     *
     * Unreachable today — `build-plugin-frames.mjs` runs an ordinary `vite build` — which is the
     * argument for a cheap assertion rather than for machinery that would make `write: false` work.
     */
    configResolved(config) {
      if (config.build.write === false) {
        throw new Error(
          `plugin frame ${frame}: this build has build.write false, and the frame cannot be assembled `
          + "from output that was never written",
        );
      }
    },
    /*
     * Reset per build, because **a plugin instance outlives one build**: Rollup reuses it across
     * watch rebuilds. Also raised in review, and it is the more dangerous direction — a stale
     * `true` would let a rebuild that wrote nothing be assembled over, while a stale `false` would
     * skip a good one and ship a frame that still fetches its chunks. An opaque-origin iframe
     * cannot fetch anything, so that frame is broken at runtime with nothing said at build time.
     *
     * Nothing runs `vite build --watch` on a frame today (`build-plugin-frames.mjs` runs one build
     * per frame), so this is a latent trap rather than a live bug. It is one line.
     */
    buildStart() {
      wroteOutput = false;
    },
    writeBundle() {
      wroteOutput = true;
    },
    // After every other plugin has written its files: Vite's own import-analysis pass rewrites
    // `__VITE_PRELOAD__` in `generateBundle` *after* user plugins, so the assembly reads the finished
    // files from disk rather than the in-memory chunks.
    async closeBundle() {
      const page = join(outDir, spec.entry);
      /*
       * Nothing was written, so there is nothing to assemble and **nothing to say**: the build
       * already has an error and Rollup is about to report it. A line here would only push it up
       * the scrollback, which is what made the original defect hard to see.
       */
      if (!wroteOutput) return;
      let html: string;
      try {
        html = await readFile(page, "utf8");
      } catch (error) {
        /*
         * The build succeeded and the document still is not there, which is a different fault and
         * still worth failing over -- a frame that shipped un-inlined would fetch chunks its opaque
         * origin cannot reach, and would fail at runtime in a sandboxed iframe rather than here.
         * Named rather than left as a bare `ENOENT`, because "the build wrote no document" is the
         * fact, and the path alone was what sent this diagnosis in the wrong direction for an hour.
         */
        throw new Error(
          `plugin frame ${frame}: the build reported no error but wrote no ${spec.entry} to ${outDir}`,
          { cause: error },
        );
      }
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
        if (spec.package === undefined) throw new Error(`plugin frame ${frame} names an upstream script but no package to resolve it from`);
        const packageRequire = createRequire(resolve(packageRoot, `node_modules/${spec.package}/package.json`));
        const bootstrapOverride = process.env.CADRE_PLUGIN_BOOTSTRAP_PATH;
        if (bootstrapOverride !== undefined && (spec.bootstrap?.length ?? 0) !== 1) {
          throw new Error("CADRE_PLUGIN_BOOTSTRAP_PATH requires a frame with exactly one bootstrap script");
        }
        const scripts = await Promise.all((spec.bootstrap ?? []).map(async (entry) => {
          const path = bootstrapOverride === undefined ? packageRequire.resolve(entry) : resolve(bootstrapOverride);
          if (bootstrapOverride !== undefined) console.log(`[cadre] ${frame} frame uses local bootstrap ${path}`);
          return (await readFile(path, "utf8")).replace(/<\/script/gi, "<\\/script");
        }));
        if (spec.upstream !== undefined) {
          // Counted source patches adapt APIs that cannot work in an opaque frame; a changed upstream
          // release fails the build instead of silently leaving a dead dialog or network path.
          const override = process.env.CADRE_PLUGIN_UPSTREAM_PATH;
          const upstreamPath = override === undefined ? packageRequire.resolve(spec.upstream) : resolve(override);
          if (override !== undefined) console.log(`[cadre] ${frame} frame uses local upstream ${upstreamPath}`);
          const upstream = patchUpstream(spec.plugin ?? frame, await readFile(upstreamPath, "utf8"));
          scripts.push(upstream.replace(/<\/script/gi, "<\\/script"));
        }
        html = html.replace(/<\/script>/, () => `</script>\n${scripts.map((script) => `<script type="module">${script}</script>`).join("\n")}`);
      }
      if (/<(script|link)\b[^>]*\b(src|href)="\/assets\//.test(html)) throw new Error("plugin frame still references /assets/ after inlining");
      if (/url\((["']?)\/assets\//.test(html)) throw new Error("plugin frame still references an /assets/ file from CSS or JS after inlining");
      // Vite names the document after its source file; the shipped name is what the build script
      // asked for (the manifest's `frame/<contribution>.html`, or the loader's own name).
      await writeFile(join(outDir, outFile), html);
      if (spec.entry !== outFile) await rm(page, { force: true });
      for (const file of taken) await rm(file, { force: true });
      await rm(join(outDir, "assets"), { recursive: true, force: true });
      await rm(join(outDir, "favicon.png"), { force: true });
      },
  };
}

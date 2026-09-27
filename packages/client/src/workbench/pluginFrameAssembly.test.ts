import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { frameAssembly, type FrameSpec } from "../../plugin-frame-assembly.js";

/**
 * What the single-file assembly does when the build it is assembling for wrote nothing.
 *
 * # Why this is worth a test file of its own
 *
 * Vite closes the bundle in a `finally` while unwinding a failed build, so `closeBundle` runs even
 * when nothing was written. The assembly opened the entry document unconditionally, so on *any*
 * build failure the `readFile` threw `ENOENT` and Rollup reported that in place of the real error.
 *
 * Every build failure in a plugin frame therefore surfaced as `ENOENT: ... dist-plugin/<frame>.html`
 * — a complaint about a file that was never going to exist — with the actual cause discarded. It
 * cost an hour of looking at the wrong thing: a stale `@cadre/protocol/dist` missing its
 * `plugin-anchors` subpath made `pnpm dev:gui` fail with that ENOENT and nothing else, and the real
 * message (`Rollup failed to resolve import "@cadre/protocol/plugin-anchors"`) only appeared after a
 * placeholder document was put in place by hand so the read could succeed.
 *
 * The hooks are driven directly rather than through a real `vite build`: the failure paths are about
 * *which* error survives, and a build harness that had to produce a genuine resolve error in a temp
 * project would take seconds per case and prove the same thing less clearly.
 */
const SPEC: FrameSpec = { entry: "asset-studio.html" };

/**
 * The hooks the assembly declares, as Rollup would call them.
 *
 * Looked up **non-optionally**, and that matters: an earlier version called them through `?.()`,
 * which resolves to `undefined` for a hook that has been renamed or removed — so the two cases below
 * that assert "it does nothing" would have passed against a plugin with no `closeBundle` at all.
 * Raised in review. Reaching for a missing hook is now a failure in the fixture rather than a green
 * test of nothing.
 */
function hooks(outDir: string) {
  const plugin = frameAssembly({
    frame: "asset-studio",
    spec: SPEC,
    outDir,
    // Never reached: `SPEC` names no `upstream` or `bootstrap`, so nothing resolves from here.
    packageRoot: outDir,
  }) as unknown as Record<string, unknown>;
  const hook = <T>(name: string): T => {
    const found = plugin[name];
    if (typeof found !== "function") throw new Error(`the assembly declares no ${name} hook`);
    return found as T;
  };
  return {
    buildStart: hook<() => void>("buildStart"),
    writeBundle: hook<() => void>("writeBundle"),
    closeBundle: hook<() => Promise<void>>("closeBundle"),
  };
}

/** A frame's hooks over a directory of its own, so no case can touch the real `dist-plugin`. */
async function assembly() {
  const outDir = await mkdtemp(join(tmpdir(), "cadre-frame-"));
  return { outDir, ...hooks(outDir) };
}

/** A document with one external script, and the script it points at. */
async function writeBuildOutput(outDir: string): Promise<string> {
  const page = join(outDir, "asset-studio.html");
  await mkdir(join(outDir, "assets"), { recursive: true });
  await writeFile(join(outDir, "assets", "app.js"), "console.log(1)");
  await writeFile(page, '<html><body><script type="module" src="/assets/app.js"></script></body></html>');
  return page;
}

describe("the plugin frame single-file assembly", () => {
  /*
   * **The defect**, and there is exactly one state to put it in.
   *
   * The signal is *positive* — did `writeBundle` run — rather than a list of failure hooks, so every
   * way a build can fail collapses into this one case: `buildStart` ran and nothing after it did.
   * That is what a bad import does, and a missing dependency, and a failed write to disk.
   *
   * The first version of this fix recorded failure instead, from `buildEnd(error)` and
   * `renderError`, and an independent review showed the enumeration was incomplete — Rollup fires
   * `renderError` only from a `catch` around chunk rendering, so a throw from another plugin's
   * `generateBundle`, a failed write, or a rejected `writeBundle` reached `closeBundle` with neither
   * hook fired and was still reported as a missing document. Two cases here tested the two hooks;
   * one case tests the property, and cannot go stale as Rollup's hook set moves.
   */
  it("does nothing when the build wrote no output, rather than throwing about the missing document", async () => {
    const { buildStart, closeBundle } = await assembly();

    buildStart();

    await expect(closeBundle()).resolves.toBeUndefined();
  });

  /*
   * A plugin instance **outlives one build** — Rollup reuses it across watch rebuilds — so the
   * signal has to be cleared per build, or a rebuild that wrote nothing inherits the previous one's
   * permission to assemble and goes back to reporting a missing document over the real error.
   *
   * # This case is written to be able to fail, which the first version was not
   *
   * The obvious shape — succeed, then fail, then assert `closeBundle` resolves — passes with or
   * without the reset, because rebuild A's assembled document is still on disk for a stale `true` to
   * find and harmlessly re-assemble. Found by emptying the reset and watching all six cases stay
   * green. Deleting the document is what makes the two outcomes distinguishable: with the reset this
   * skips, and without it the read fails and the missing-document error is thrown over whatever
   * rebuild B's real error was.
   */
  it("does nothing for a rebuild that wrote nothing after one that succeeded", async () => {
    const { outDir, buildStart, writeBundle, closeBundle } = await assembly();
    buildStart();
    const page = await writeBuildOutput(outDir);
    writeBundle();
    await closeBundle();

    // Rebuild B fails before writing anything, so nothing of it is on disk.
    await rm(page);
    buildStart();

    await expect(closeBundle()).resolves.toBeUndefined();
  });

  /*
   * A build that never writes cannot be assembled, and must say so rather than skip.
   *
   * `write: false` generates without touching disk, so `writeBundle` does not fire and the guard
   * would return quietly — leaving a frame whose scripts are still external, which an opaque-origin
   * iframe cannot fetch. Loud at config time beats silent at build time and broken at runtime.
   */
  it("refuses a build configured not to write", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "cadre-frame-"));
    const plugin = frameAssembly({ frame: "asset-studio", spec: SPEC, outDir, packageRoot: outDir });
    const configResolved = (plugin as { configResolved?: (config: unknown) => void }).configResolved;

    expect(() => configResolved?.({ build: { write: false } })).toThrow(/never written/);
    // And an ordinary build is left alone.
    expect(() => configResolved?.({ build: { write: true } })).not.toThrow();
  });

  /*
   * The positive case, and what a wrongly-skipped assembly would silently omit: the script's body
   * ends up in the document and the `src` is gone. A frame shipped un-inlined fetches chunks its
   * opaque origin cannot reach, so it fails inside the sandbox at runtime with nothing said here.
   */
  it("inlines the document's scripts when the build wrote output", async () => {
    const { outDir, buildStart, writeBundle, closeBundle } = await assembly();
    buildStart();
    const page = await writeBuildOutput(outDir);
    writeBundle();

    await closeBundle();

    const html = await readFile(page, "utf8");
    expect(html).toContain("console.log(1)");
    expect(html).not.toContain('src="/assets/app.js"');
  });

  /*
   * A build that wrote output and still no document is a different fault, and still worth failing
   * over — the un-inlined frame above is the consequence. What changes is the message: it names the
   * fact rather than leaving a bare `ENOENT` path to be misread as the cause.
   */
  it("names the fault when a build that wrote output has no document", async () => {
    const { buildStart, writeBundle, closeBundle } = await assembly();
    buildStart();
    writeBundle();

    await expect(closeBundle()).rejects.toThrow(/wrote no asset-studio\.html/);
  });

  // The original ENOENT is kept as the cause rather than discarded: the path is still the useful
  // detail once the sentence has said what kind of fault this is.
  it("keeps the underlying read failure as the cause", async () => {
    const { buildStart, writeBundle, closeBundle } = await assembly();
    buildStart();
    writeBundle();

    const error = await closeBundle().catch((caught: unknown) => caught);

    expect((error as { cause?: { code?: string } }).cause?.code).toBe("ENOENT");
  });
});

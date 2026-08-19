/**
 * @vitest-environment node
 *
 * Every rollup entry must be buildable at the browser baseline `vite.config.ts` declares.
 *
 * This is not a "no top-level await" style rule. The rule is that the entries and the declared
 * target agree, so it reads the target back out of the resolved config rather than naming one:
 * raise `build.target` on purpose and this test follows, while an entry that quietly outgrows the
 * baseline fails here instead of 28 seconds into `vite build` on CI. That is the failure this
 * exists for - #311 shipped a top-level `await` in `src/main.tsx` and turned `main` red, because
 * nothing but a full build noticed.
 *
 * `esbuild.transform` is the same check `vite build` runs, and it reproduces the same message
 * verbatim, "+ 2 overrides" and all - those two being Vite's `defaultEsbuildSupported`
 * (`dynamic-import`, `import-meta`), which it forces on regardless of the target list. What this
 * does *not* cover is a dependency: `vite build` applies the check to the bundled chunk, so a
 * top-level `await` inside an imported module would reach it and not this. Bundling here to close
 * that gap would mean pulling the whole monaco graph through esbuild on every unit run, which is
 * not worth it - the entries are where boot code is written, and where #311 put it.
 */
import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig, transformWithEsbuild } from "vite";

const clientRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

/** The two `build.rollupOptions.input` entries, by the html that loads each. */
const ENTRIES = ["src/main.tsx", "src/scenarios/main.tsx"];

/**
 * What `renderChunk` is given, read back from the config rather than restated.
 *
 * `build` rather than `serve`: the dev server transpiles to `esnext` and never applies a baseline,
 * which is exactly why this only ever failed in a build.
 */
async function declaredTarget(): Promise<string | string[]> {
  const config = await resolveConfig({ root: clientRoot }, "build", "production", "production");
  return config.build.target as string | string[];
}

describe("the client entries against the declared browser baseline", () => {
  it("resolves a real target from vite.config.ts", async () => {
    const target = await declaredTarget();
    // A `false` or empty target would disable the check and make every case below vacuous.
    expect(target).toBeTruthy();
    expect(Array.isArray(target) ? target.length : 1).toBeGreaterThan(0);
  });

  it.each(ENTRIES)("builds %s", async (entry) => {
    const target = await declaredTarget();
    const file = resolve(clientRoot, entry);
    const code = await readFile(file, "utf8");
    await expect(
      transformWithEsbuild(code, file, {
        target,
        format: "esm",
        // Vite's `defaultEsbuildSupported`, forced on in both the transform and the renderChunk
        // paths. Named here so the target this asserts against is the one the build uses.
        supported: { "dynamic-import": true, "import-meta": true },
      }),
    ).resolves.toBeTruthy();
  });
});

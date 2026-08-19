/**
 * @vitest-environment node
 *
 * Every rollup entry must be transpilable at the browser baseline `vite.config.ts` declares.
 *
 * This is not a "no top-level await" style rule. The rule is that the entries and the declared
 * target agree, so it reads the target back out of the resolved config rather than naming one:
 * raise `build.target` on purpose and this test follows, while an entry that quietly outgrows the
 * baseline fails here instead of half a minute into `vite build` on CI. That is the failure this
 * exists for - #311 shipped a top-level `await` in `src/main.tsx` and turned `main` red, because
 * nothing short of a full build noticed.
 *
 * `esbuild` is the same check `vite build` runs, and it reproduces the message verbatim, "+ 2
 * overrides" and all - those two being Vite's `defaultEsbuildSupported` (`dynamic-import`,
 * `import-meta`), which it forces on regardless of the target list.
 *
 * **The gap, stated rather than implied.** `vite build` applies this to each generated *chunk*,
 * while this applies it to each entry's own source. So a top-level `await` inside an imported
 * module reaches the build and not this test. Closing that would mean pulling the whole monaco
 * graph through esbuild on every unit run, which is not a trade worth making: boot code is written
 * in the entries, which is where #311 put it, and the build still catches the rest.
 */
import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig, transformWithEsbuild } from "vite";

const clientRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

interface DeclaredBuild {
  /** What `renderChunk` is given. `false` would disable the check entirely. */
  target: string | string[] | false;
  /** How many html files `build.rollupOptions.input` names. */
  htmlCount: number;
  /** Absolute paths to the module each of those html files loads. */
  entries: string[];
}

/**
 * The build's own view of itself, resolved once (~40 ms) and shared by every case.
 *
 * `"build"` rather than `"serve"`: the dev server transpiles to `esnext` and applies no baseline
 * at all, which is exactly why this only ever failed in a build.
 *
 * The entries are **walked** from `build.rollupOptions.input` rather than listed here. Listing them
 * was the first shape of this and would have gone stale in silence - a third html added to the
 * config would leave the suite green while covering nothing, which is the failure mode the check
 * itself is meant to prevent. So the inputs are the html files, and each one's
 * `<script type="module">` is the entry: the same hop rollup makes.
 */
const declared: Promise<DeclaredBuild> = (async () => {
  const config = await resolveConfig({ root: clientRoot }, "build", "production", "production");
  const input = config.build.rollupOptions.input;
  const htmls = typeof input === "string" ? [input] : Array.isArray(input) ? input : Object.values(input ?? {});
  const entries: string[] = [];
  for (const html of htmls) {
    const markup = await readFile(html, "utf8");
    for (const [, src] of markup.matchAll(/<script[^>]+type="module"[^>]+src="([^"]+)"/g)) {
      entries.push(resolve(clientRoot, src.replace(/^\//, "")));
    }
  }
  return { target: config.build.target as string | string[] | false, htmlCount: htmls.length, entries };
})();

const rel = (file: string): string => relative(clientRoot, file).replace(/\\/g, "/");

describe("the client entries against the declared browser baseline", () => {
  /**
   * The anti-vacuity guard, and the reason it is not an equality against a written-out list.
   *
   * Both halves of the check below can pass by doing nothing: a `false` target makes esbuild
   * accept anything, and an empty entry list makes the loop assert nothing. What is asserted is
   * that every html input contributed a module and that the app's own entry is among them - which
   * stays true, and stays meaningful, when a third entry is added.
   */
  it("has a real target and found the module behind every html input", async () => {
    const { target, htmlCount, entries } = await declared;
    expect(target).toBeTruthy();
    expect(Array.isArray(target) ? target.length : 1).toBeGreaterThan(0);
    expect(htmlCount).toBeGreaterThan(0);
    expect(entries.length).toBeGreaterThanOrEqual(htmlCount);
    expect(entries.map(rel)).toContain("src/main.tsx");
  });

  // "transpiles", not "builds": this is each entry's own source at the declared target, not the
  // bundle. See the gap noted at the top of the file.
  it("transpiles every entry at the declared target", async () => {
    const { target, entries } = await declared;
    for (const file of entries) {
      const code = await readFile(file, "utf8");
      await expect(
        transformWithEsbuild(code, file, {
          target: target as string | string[],
          format: "esm",
          // Vite's `defaultEsbuildSupported`, forced on in both the transform and the renderChunk
          // paths. Named here so what this asserts against is what the build asserts against.
          supported: { "dynamic-import": true, "import-meta": true },
        }),
        // esbuild's own message already names the file, the line and the target list.
        `${rel(file)} is not transpilable at the declared build.target`,
      ).resolves.toBeTruthy();
    }
  });
});

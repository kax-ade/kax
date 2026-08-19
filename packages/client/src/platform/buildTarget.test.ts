// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "vite";
import { describe, expect, it } from "vitest";

/**
 * The bundler's language floor against the compiler's, which is the authoritative one.
 *
 * Two tools decide what syntax this app may contain and only one of them is consulted while you
 * work. `tsc` accepts whatever `tsconfig.base.json` allows; esbuild then re-reads the emitted
 * bundle against `build.target` and refuses anything newer. When the bundler's floor is the
 * *lower* of the two -- vite's `modules` default is es2020, the tsconfig has said ES2022 since
 * it was written -- there is a band of syntax the typechecker blesses and the build rejects.
 *
 * That is not hypothetical. `main.tsx` grew a top-level `await` (ES2022), `pnpm typecheck` stayed
 * green, `vite build` died on it, and the packaged build was broken for four commits before
 * anybody ran it -- because the dev server transpiles at esnext, so nothing visible while
 * developing depends on the setting at all.
 *
 * So the invariant is a comparison, not a constant: whatever the tsconfig permits, the bundle
 * must be able to carry. Asserting `target === "es2022"` instead would restate the config and
 * pass happily the day somebody raises the TypeScript target and leaves this one behind.
 *
 * Node rather than jsdom: reads files, and resolves a vite config.
 */
const CLIENT_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const TSCONFIG = resolve(CLIENT_ROOT, "..", "..", "tsconfig.base.json");

/**
 * The year out of an `esNNNN`, with the two open-ended spellings mapped to their extremes.
 *
 * `esnext` is "newer than anything named", so it can never be the lower bound of a failure;
 * `es5`/`es6` predate the naming scheme and are floors low enough that any comparison against a
 * modern tsconfig should fail loudly rather than silently skip.
 */
function esYear(value: string): number | undefined {
  const name = value.toLowerCase();
  if (name === "esnext") return Number.POSITIVE_INFINITY;
  if (name === "es5") return 2009;
  if (name === "es6") return 2015;
  const match = /^es(\d{4})$/.exec(name);
  return match ? Number(match[1]) : undefined;
}

describe("the client's build target", () => {
  it("is never older than the TypeScript target that decides what may be written", async () => {
    const tsTarget = (JSON.parse(readFileSync(TSCONFIG, "utf8")) as { compilerOptions: { target: string } })
      .compilerOptions.target;
    const required = esYear(tsTarget);
    expect(required, `tsconfig.base.json target "${tsTarget}" is not an ES version this test understands`)
      .toBeDefined();

    const config = await resolveConfig({ root: CLIENT_ROOT, logLevel: "silent" }, "build", "production");
    /*
     * Normalised to a list because the two shapes mean the same thing: an explicit string, or the
     * array vite expands `modules` into. The browser names in that array (`chrome87`, `safari14`)
     * are not an ES level and are dropped -- what constrains syntax is the `esNNNN` entry, and a
     * target with none at all is one this test cannot vouch for.
     */
    const declared = config.build.target;
    /*
     * `false` switches the transpile pass off entirely, so there is no floor left to be under
     * and nothing here to defend. Satisfied rather than unreadable: falling through would fail
     * the assertion below on a config that is in fact maximally permissive.
     */
    if (declared === false) return;
    const targets = Array.isArray(declared) ? declared : [declared ?? ""];
    const levels = targets.map(esYear).filter((year): year is number => year !== undefined);
    expect(levels, `build.target ${JSON.stringify(declared)} names no ES version`).not.toHaveLength(0);

    expect(Math.min(...levels), `build.target is below ${tsTarget}, so \`tsc\` will accept syntax \`vite build\` rejects`)
      .toBeGreaterThanOrEqual(required as number);
  });
});

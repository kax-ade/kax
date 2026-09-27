import { readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";

/**
 * Every TypeScript file at this package's root is in the typecheck program.
 *
 * # What this is fencing
 *
 * `tsc` builds its program from `include`, so a file nothing under `src` imports is simply not
 * compiled. `include` was `["src", "e2e"]`, which meant **no version of this repository had ever
 * typechecked `vite.config.ts`** — the file that configures the build, the dev server and the test
 * runner. It had a real type error in it, sitting unseen: two esbuild versions in the tree give
 * `optimizeDeps.esbuildOptions.plugins` and the plugin passed to it incompatible `Plugin` types.
 *
 * It was found by accident. A test imported `vite.plugin.config.ts`, which pulls `vite.config.ts`
 * in behind it, and the error surfaced in a PR that had nothing to do with either.
 *
 * The gap is invisible by construction: adding a file at this package's root produced no error, no
 * warning and no signal of any kind, and `pnpm typecheck` stayed green. So the property is asserted
 * here rather than left to be rediscovered — the same reason `pluginBundles.test.ts` asserts the
 * three plugin registries agree instead of trusting them to.
 *
 * # Why it asks `tsc` instead of reading `tsconfig.json`
 *
 * The first version parsed the config and looked for a `*.ts` pattern in `include`. An independent
 * review took that apart, and it was right on every count: it ignored `exclude` (so
 * `"exclude": ["vite.config.ts"]` would have passed while `tsc` skipped the file), it ignored an
 * `exclude` inherited through `extends`, it knew nothing of `.tsx`/`.mts`/`.cts`, and its
 * hand-rolled JSONC stripper handled only whole-line `//` comments — so a trailing comment or a
 * `/* … *\/` block in a config that is *deliberately* heavily commented would have failed the parse
 * rather than the property.
 *
 * TypeScript's own config reader resolves `include`, `exclude`, `extends` and the globs, and answers
 * with the file list it would compile. Asking the compiler what is in its program is the only
 * version of this check that cannot disagree with the compiler, and it type-checks nothing.
 */
const CLIENT_DIR = resolve(fileURLToPath(import.meta.url), "../../..");

/**
 * The extensions `tsc` compiles, so that a root file in any of them is caught.
 *
 * `.d.ts` is deliberately **not** filtered out. A declaration file at the root is in the program
 * like any other, and it is the one kind that can reach into `src` — a `declare global` there
 * changes how every source file is checked — so if one ever appears it should be covered rather
 * than excused. Raised in review.
 */
const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

/** The files `tsc` says it would compile, relative to this package and slash-separated. */
function programFiles(): Set<string> {
  const configPath = resolve(CLIENT_DIR, "tsconfig.json");
  /*
   * TypeScript's own config reader rather than a spawned `tsc --showConfig`. The same authority --
   * this is the code the compiler runs -- without a subprocess, and without having to locate the
   * `tsc` bin, which pnpm does not hoist to the workspace root.
   */
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, " "));
    },
  });
  if (parsed === undefined) throw new Error(`could not read ${configPath}`);
  return new Set(parsed.fileNames.map((file) => relative(CLIENT_DIR, file).split("\\").join("/")));
}

describe("the client's typecheck program", () => {
  it("compiles every TypeScript file at this package's root", () => {
    const rootTs = readdirSync(CLIENT_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && TS_EXTENSIONS.some((ext) => entry.name.endsWith(ext)))
      .map((entry) => entry.name)
      .sort();

    // Not an empty expectation dressed up as a passing test: these files exist, and a readdir that
    // answered nothing would make the assertion below vacuously true.
    expect(rootTs.length).toBeGreaterThan(0);
    expect(rootTs).toContain("vite.config.ts");

    const inProgram = programFiles();
    const missing = rootTs.filter((file) => !inProgram.has(file));

    expect(missing, "tsc would not compile these; widen tsconfig's include, or narrow its exclude").toEqual([]);
  });

  /*
   * `src` and `e2e` are the other two halves of the program, and each is load-bearing for a reason
   * its own comment in the config gives — the e2e specs in particular are only ever typechecked
   * here, never by a build. Asserted through the same resolved list, so narrowing the program is
   * never a silent edit whichever knob does it.
   */
  it.each([
    ["src", "src/main.tsx"],
    ["e2e", "e2e/csp.spec.ts"],
  ])("compiles %s", (_label, witness) => {
    expect(programFiles()).toContain(witness);
  });
});

/**
 * The no-plugins path (#740) must never be a silent one. Without `plugins/`, `vite.config.ts`
 * leaves the plugin-dependent tests out of this run and prints how many; this file is what keeps
 * that from happening somewhere it should not.
 *
 * `CADRE_REQUIRE_PLUGINS=1` is set by every workflow that fetches the submodule, so in CI the
 * bundled plugins must be here and nothing may be skipped. `scripts/check-test-env-gates.mjs`
 * declares the variable as a gate, so a workflow that stops assigning it fails that check.
 */
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM build helper
import { bundledPluginsAlias, pluginsMode } from "../../../scripts/bundled-plugins.mjs";
// @ts-expect-error plain ESM build helper
import { pluginDependentPaths } from "../../../scripts/plugin-dependent-files.mjs";

const mode = pluginsMode() as "present" | "absent";

describe("bundled plugins", () => {
  it.runIf(process.env.CADRE_REQUIRE_PLUGINS === "1")("are present wherever they are required, so no test was skipped", () => {
    expect(mode).toBe("present");
  });

  it("are skipped only with a count, and only when absent", () => {
    const tests = (pluginDependentPaths() as string[]).filter((path) => /^src\/.*\.test\.tsx?$/.test(path));
    // The closure finds the plugin tests in either mode; whether they run is decided by `mode`.
    expect(tests.length).toBeGreaterThan(0);
    expect(tests).not.toContain("src/plugins/bundled/pluginsMode.test.ts");
    if (mode === "absent") console.log(`[cadre] ${tests.length} plugin-dependent test files skipped: plugins/ is not checked out`);
  });

  it("resolve the seam to the full module or its stand-in", () => {
    const present = bundledPluginsAlias("present");
    const absent = bundledPluginsAlias("absent");
    expect("#bundled-plugins/host".replace(present.find, present.replacement)).toMatch(/bundled[\\/]host$/);
    expect("#bundled-plugins/host".replace(absent.find, absent.replacement)).toMatch(/bundled[\\/]host\.none$/);
  });
});

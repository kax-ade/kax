import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FETCH_COMMAND, absentPluginsNotice, bundledPluginsMode, pluginsRequiredBy, pluginsSubmoduleProblem } from "./check-plugins-submodule.mjs";

const GITMODULES = '[submodule "plugins"]\n\tpath = plugins\n\turl = https://github.com/DASHUIBOJI/gear-cadre-plugins.git\n';

function checkout({ gitmodules = GITMODULES, plugins } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cadre-submodule-"));
  if (gitmodules !== null) writeFileSync(join(root, ".gitmodules"), gitmodules);
  if (plugins !== undefined) {
    mkdirSync(join(root, "plugins"));
    for (const [name, file] of Object.entries(plugins)) {
      mkdirSync(join(root, "plugins", name));
      if (file) writeFileSync(join(root, "plugins", name, file), "{}");
    }
  }
  return root;
}

test("an uninitialised submodule is refused with the command that fetches it", () => {
  for (const root of [checkout({ plugins: {} }), checkout()]) {
    const problem = pluginsSubmoduleProblem(root);
    assert.ok(problem, "an empty or missing plugins/ is a problem");
    assert.ok(problem.includes(FETCH_COMMAND), problem);
  }
});

test("a directory without a package in it does not count as fetched", () => {
  // `.github/` and `scripts/` sit at the submodule's root and are not packages.
  assert.ok(pluginsSubmoduleProblem(checkout({ plugins: { ".github": null, scripts: null } })));
});

test("a fetched submodule passes, by manifest or by package.json", () => {
  assert.equal(pluginsSubmoduleProblem(checkout({ plugins: { "zero-theme": "manifest.json" } })), undefined);
  assert.equal(pluginsSubmoduleProblem(checkout({ plugins: { "frame-runtime": "package.json" } })), undefined);
});

test("a tree that does not declare the submodule is left alone", () => {
  // The web image copies a few package.json files and no .gitmodules; it never needs plugins/.
  assert.equal(pluginsSubmoduleProblem(checkout({ gitmodules: null })), undefined);
  assert.equal(pluginsSubmoduleProblem(checkout({ gitmodules: '[submodule "x"]\n\tpath = vendor/x\n' })), undefined);
});

test("an absent plugins/ is optional unless the build requires it", () => {
  const empty = checkout({ plugins: {} });
  assert.equal(bundledPluginsMode(empty, {}), "absent");
  assert.equal(bundledPluginsMode(empty, { CADRE_REQUIRE_PLUGINS: "0" }), "absent");
  assert.equal(bundledPluginsMode(checkout({ plugins: { core: "manifest.json" } }), { CADRE_REQUIRE_PLUGINS: "1" }), "present");
});

test("CI and official builds refuse an absent plugins/ with the fetch command", () => {
  const empty = checkout({ plugins: {} });
  for (const env of [{ CADRE_REQUIRE_PLUGINS: "1" }, { CADRE_UPDATE_FEED_URL: "https://feed.example" }]) {
    assert.throws(() => bundledPluginsMode(empty, env), (error) => error.message.includes(FETCH_COMMAND));
  }
});

test("a requirement it cannot read is refused rather than read as optional", () => {
  // `=true` quietly meaning "not required" would be the silent pass the variable exists to stop.
  for (const value of ["true", "yes", "2"]) {
    assert.throws(() => pluginsRequiredBy({ CADRE_REQUIRE_PLUGINS: value }), /not understood/);
  }
  assert.equal(pluginsRequiredBy({ CADRE_UPDATE_FEED_URL: "" }), undefined);
});

test("the phone app's build does not require plugins/, even where every other build does", () => {
  const root = checkout({ plugins: [] });
  const env = { CADRE_REQUIRE_PLUGINS: "1", CADRE_UPDATE_FEED_URL: "https://feed.example", CADRE_BUILD_TARGET: "capacitor" };
  assert.equal(pluginsRequiredBy(env), undefined);
  assert.equal(bundledPluginsMode(root, env), "absent");
  // Only that target: the same environment without it still refuses.
  assert.throws(() => bundledPluginsMode(root, { CADRE_REQUIRE_PLUGINS: "1" }), /requires it/);
});

test("the notice for a skipped step names the reason and the command", () => {
  const notice = absentPluginsNotice("the plugin packages were not built");
  assert.ok(notice.includes("the plugin packages were not built"));
  assert.ok(notice.includes(FETCH_COMMAND));
});

test("a partial plugins/ with packages but no manifest is refused, required or not", () => {
  const partial = checkout({ plugins: { "frame-runtime": "package.json" } });
  for (const env of [{}, { CADRE_REQUIRE_PLUGINS: "1" }]) {
    assert.throws(() => bundledPluginsMode(partial, env), /partly checked out/);
  }
});

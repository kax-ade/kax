import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FETCH_COMMAND, pluginsSubmoduleProblem } from "./check-plugins-submodule.mjs";

const GITMODULES = '[submodule "plugins"]\n\tpath = plugins\n\turl = https://github.com/AlayaGear/gear-cadre-plugins.git\n';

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

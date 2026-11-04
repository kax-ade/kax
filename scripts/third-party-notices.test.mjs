import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { assets, unreferencedTarballs, vendoredTarball } from "./third-party-notices.mjs";

test("an aliased script invocation actually runs the checker", () => {
  const fixture = mkdtempSync(join(tmpdir(), "cadre-notices-alias-"));
  try {
    mkdirSync(join(fixture, "packages/client/src-tauri"), { recursive: true });
    writeFileSync(join(fixture, "packages/client/src-tauri/tauri.conf.json"), "{}");
    const alias = join(fixture, "scripts");
    symlinkSync(dirname(fileURLToPath(import.meta.url)), alias, process.platform === "win32" ? "junction" : "dir");
    const result = spawnSync(process.execPath, [join(alias, "third-party-notices.mjs"), "--check"], {
      cwd: fixture,
      encoding: "utf8",
      env: { ...process.env, CADRE_REQUIRE_PLUGINS: "1", CADRE_BUILD_TARGET: "" },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /plugins\/ is empty, and this build requires it/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("vendor inventory uses portable paths and preserves assets from native tar output", () => {
  const before = process.cwd();
  const fixture = mkdtempSync(join(tmpdir(), "cadre-notices-"));
  try {
    process.chdir(fixture);
    mkdirSync("plugins/example/vendor", { recursive: true });
    mkdirSync("package/assets", { recursive: true });
    writeFileSync("plugins/example/package.json", JSON.stringify({
      dependencies: { example: "file:vendor/example.tgz" },
    }));
    writeFileSync("package/assets/studio.hdr", "fixture");
    writeFileSync("package/assets/model.glb", "fixture");
    writeFileSync("package/index.js", "export default 1;");
    execFileSync("tar", ["-czf", "plugins/example/vendor/example.tgz", "package"]);
    writeFileSync("plugins/example/vendor/unused.tgz", "fixture");

    const tarball = vendoredTarball("example");
    assert.equal(tarball, "plugins/example/vendor/example.tgz");
    assert.deepEqual(unreferencedTarballs("example", tarball), ["plugins/example/vendor/unused.tgz"]);
    assert.deepEqual(assets(tarball), ["package/assets/model.glb", "package/assets/studio.hdr"]);
  } finally {
    process.chdir(before);
    rmSync(fixture, { recursive: true, force: true });
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listPackages, frameOutputs } from "./build-plugin-packages.mjs";

test("listPackages finds every plugins/<dir>/manifest.json and skips directories without one", () => {
  const root = mkdtempSync(join(tmpdir(), "cadre-pkg-"));
  mkdirSync(join(root, "a")); writeFileSync(join(root, "a", "manifest.json"), JSON.stringify({ id: "a", contributions: [] }));
  mkdirSync(join(root, "frame-runtime")); writeFileSync(join(root, "frame-runtime", "index.ts"), "");
  mkdirSync(join(root, "leftover")); mkdirSync(join(root, "leftover", "node_modules"));
  assert.deepEqual(listPackages(root).map((p) => p.id), ["a"]);
});

test("frameOutputs maps each editor/widget contribution to the plugin-frames.json entry that builds it", () => {
  const frames = { "a.editor": { plugin: "a", entry: "a.html" }, "loader": { entry: "l.html", loader: true } };
  const manifest = { id: "a", contributions: [
    { kind: "editor", id: "a.editor", entry: "frame/a.editor.html" },
    { kind: "service", id: "a.service", runtime: "native" },
  ] };
  assert.deepEqual(frameOutputs(manifest, frames), [{ name: "a.editor", entry: "a.html", spec: frames["a.editor"], out: "frame/a.editor.html" }]);
  assert.throws(() => frameOutputs({ id: "a", contributions: [{ kind: "editor", id: "a.other", entry: "frame/a.other.html" }] }, frames), /no plugin-frames\.json entry builds a\.other/);
});

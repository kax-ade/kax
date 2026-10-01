import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage, listPackages, frameOutputs, inferredHostTriple, packageIconFile, pnpmArchitecture, requiredServiceFiles, serviceInstallSettings } from "./build-plugin-packages.mjs";

test("packageIconFile probes the package root and prefers svg; a manifest never names the file", () => {
  const root = mkdtempSync(join(tmpdir(), "cadre-pkg-icon-"));
  assert.equal(packageIconFile(root), undefined, "no icon at all");
  writeFileSync(join(root, "icon.png"), "");
  assert.equal(packageIconFile(root), "icon.png");
  writeFileSync(join(root, "icon.svg"), "<svg/>");
  assert.equal(packageIconFile(root), "icon.svg", "svg wins, as the daemon's probe does");
});

test("listPackages finds every plugins/<dir>/manifest.json and skips directories without one", () => {
  const root = mkdtempSync(join(tmpdir(), "cadre-pkg-"));
  mkdirSync(join(root, "a")); writeFileSync(join(root, "a", "manifest.json"), JSON.stringify({ id: "a", contributions: [] }));
  mkdirSync(join(root, "frame-runtime")); writeFileSync(join(root, "frame-runtime", "index.ts"), "");
  mkdirSync(join(root, "leftover")); mkdirSync(join(root, "leftover", "node_modules"));
  assert.deepEqual(listPackages(root).map((p) => p.id), ["a"]);
});

test("frameOutputs maps every frame-bearing contribution to the plugin-frames.json entry that builds it", () => {
  const frames = {
    "a.editor": { plugin: "a", entry: "a.html" },
    "a.section": { plugin: "a", entry: "s.html" },
    "a.view": { plugin: "a", entry: "v.html" },
    "loader": { entry: "l.html", loader: true },
  };
  const manifest = { id: "a", contributions: [
    { kind: "editor", id: "a.editor", entry: "frame/a.editor.html" },
    { kind: "panelSection", id: "a.section", entry: "frame/a.section.html" },
    { kind: "panelView", id: "a.view", entry: "frame/a.view.html" },
    // A kind with no frame document at all, which must not be asked for one.
    { kind: "service", id: "a.service", runtime: "native" },
    { kind: "theme", id: "a.theme" },
  ] };
  assert.deepEqual(frameOutputs(manifest, frames), [
    { name: "a.editor", entry: "a.html", spec: frames["a.editor"], out: "frame/a.editor.html" },
    { name: "a.section", entry: "s.html", spec: frames["a.section"], out: "frame/a.section.html" },
    { name: "a.view", entry: "v.html", spec: frames["a.view"], out: "frame/a.view.html" },
  ]);
  assert.throws(() => frameOutputs({ id: "a", contributions: [{ kind: "editor", id: "a.other", entry: "frame/a.other.html" }] }, frames), /no plugin-frames\.json entry builds a\.other/);
  // A frame-bearing kind whose document no entry builds throws rather than being skipped: a
  // contribution skipped here is one the package ships without its document, which the daemon then
  // refuses to serve.
  assert.throws(() => frameOutputs({ id: "a", contributions: [{ kind: "panelSection", id: "a.other", entry: "frame/a.other.html" }] }, frames), /no plugin-frames\.json entry builds a\.other/);
});

test("without rustc the host triple is inferred from node, and pnpmArchitecture reads it the same way", () => {
  assert.equal(inferredHostTriple("win32", "x64"), "x86_64-pc-windows-msvc");
  assert.equal(inferredHostTriple("darwin", "arm64"), "aarch64-apple-darwin");
  assert.equal(inferredHostTriple("linux", "x64"), "x86_64-unknown-linux-gnu");
  assert.equal(inferredHostTriple("freebsd", "arm64"), "aarch64-unknown-linux-gnu");
  for (const [platform, arch, os, cpu] of [["win32", "x64", "win32", "x64"], ["darwin", "arm64", "darwin", "arm64"], ["linux", "arm64", "linux", "arm64"]]) {
    assert.deepEqual(pnpmArchitecture(inferredHostTriple(platform, arch)), { os, cpu, sharp: `sharp-${os}-${cpu}` });
  }
});

test("requiredServiceFiles names the entry, the IPC helper and the target's native paths, and nothing for a package without a service entry", () => {
  const assetStudio = { id: "cadre.asset-studio", contributions: [{ kind: "service", id: "s", runtime: "native", entry: "service/service.mjs" }] };
  assert.deepEqual(requiredServiceFiles(assetStudio, "aarch64-apple-darwin"), [
    "service.mjs", "cadre-ipc.mjs", join("node_modules", "@img", "sharp-darwin-arm64"), join("node_modules", "saxes", "saxes.js"),
  ]);
  const uiStudio = { id: "cadre.ui-studio", contributions: [{ kind: "service", id: "s", runtime: "node", entry: "service/service.mjs" }] };
  assert.ok(requiredServiceFiles(uiStudio, "x86_64-pc-windows-msvc").includes("cadre-ipc.mjs"), "every node service ships the helper");
  // A `daemon` service names an entry too: its compiled-in router supervises the Node child.
  const gearZero = { id: "cadre.gear-zero-sync", contributions: [{ kind: "service", id: "s", runtime: "daemon", entry: "service/service.mjs" }] };
  assert.deepEqual(requiredServiceFiles(gearZero, "aarch64-apple-darwin"), [
    "service.mjs", "cadre-ipc.mjs", join("node_modules", "playwright-core", "package.json"), join("node_modules", "pngjs", "package.json"),
  ]);
  const gearZeroHelp = { ...gearZero, id: "cadre.gear-zero-help" };
  assert.deepEqual(requiredServiceFiles(gearZeroHelp, "aarch64-apple-darwin"), requiredServiceFiles(gearZero, "aarch64-apple-darwin"));
  assert.deepEqual(requiredServiceFiles({ id: "cadre.godot-play", contributions: [{ kind: "service", id: "s", runtime: "native" }] }, "x86_64-pc-windows-msvc"), []);
  assert.throws(() => requiredServiceFiles({ id: "stranger", contributions: [{ kind: "service", id: "s", runtime: "node", entry: "service/service.mjs" }] }, "x86_64-pc-windows-msvc"), /lists no files for it/);
});

test("a package whose service step fails is left without a manifest, so nothing reads the half-built dist as a package", () => {
  const dir = mkdtempSync(join(tmpdir(), "cadre-pkg-half-"));
  const manifest = { id: "stranger", contributions: [{ kind: "service", id: "s", runtime: "node", entry: "service/service.mjs" }] };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "icon.svg"), "<svg/>");
  assert.throws(() => buildPackage({ id: "stranger", dir, manifest }, "x86_64-pc-windows-msvc"), /lists no files for it/);
  assert.equal(existsSync(join(dir, "dist", "icon.svg")), true, "the build had started");
  assert.equal(existsSync(join(dir, "dist", "manifest.json")), false, "but the manifest is written last");
  assert.deepEqual(listPackages(dir).map((p) => p.id), [], "and dist/ is not a package");
});

test("a service's install settings name the target, not the host, and tolerate skipped build scripts", () => {
  // The flags this replaced (`--config.supportedArchitectures.os=...`) were ignored by pnpm, so a
  // cross-target build resolved the host's `sharp`. The workspace-file form is the one pnpm reads.
  const settings = serviceInstallSettings(pnpmArchitecture("x86_64-pc-windows-msvc"));
  assert.match(settings, /^supportedArchitectures:\n {2}os: \[win32\]\n {2}cpu: \[x64\]\n/);
  assert.match(settings, /^strictDepBuilds: false$/m);
});

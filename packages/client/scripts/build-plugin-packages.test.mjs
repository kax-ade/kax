import { spawnSync } from 'node:child_process';
import { encodeFrame } from '../../../plugins/frame-runtime/service-ipc.mjs';
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pluginPackages from "./build-plugin-packages.mjs";
import {
  FRAMES,
  buildPackage,
  listPackages,
  frameOutputs,
  inferredHostTriple,
  missingFrameOutputs,
  agentFiles,
  packageIconFile,
  pluginPackageReuseProblems,
  pnpmArchitecture,
  requiredServiceFiles,
  serviceInstallSettings,
  sharedModules,
} from "./build-plugin-packages.mjs";

test("desktop packaging requires every core package, even with no private submodule", () => {
  const ids = ["cadre.git-panel", "cadre.core", "cadre.github"];
  const packages = ids.map((id) => ({ id }));
  assert.deepEqual(pluginPackages.requireCorePluginPackages(packages), packages);
  assert.throws(() => pluginPackages.requireCorePluginPackages([]), /missing core plugin packages.*cadre.git-panel.*cadre.core.*cadre.github/);
  for (const id of ids) {
    assert.throws(() => pluginPackages.requireCorePluginPackages(packages.filter((pkg) => pkg.id !== id)), (error) => error.message.includes(id));
  }
  assert.throws(() => pluginPackages.requireCorePluginPackages([...packages, packages[0]]), /duplicate core plugin package.*cadre.git-panel/);
});

test("packaging checks built identity and panel frames rather than trusting the source manifest", () => {
  const dir = mkdtempSync(join(tmpdir(), "cadre-pkg-verify-"));
  const pkg = { id: "cadre.core", dir, manifest: { id: "cadre.core", contributions: [] } };
  const triple = "x86_64-pc-windows-msvc";
  assert.throws(() => pluginPackages.verifyBuiltPackage(pkg, triple), /is not built/);
  mkdirSync(join(dir, "dist", "frame"), { recursive: true });
  const path = join(dir, "dist", "manifest.json");
  writeFileSync(path, JSON.stringify({ id: "other", contributions: [] }));
  assert.throws(() => pluginPackages.verifyBuiltPackage(pkg, triple), /different plugin id/);
  writeFileSync(path, JSON.stringify({ id: "cadre.core", contributions: [{ kind: "panelSection", entry: "frame/summary.html" }] }));
  assert.throws(() => pluginPackages.verifyBuiltPackage(pkg, triple), /frame\/summary.html was not built/);
  writeFileSync(join(dir, "dist", "frame", "summary.html"), "<html/>");
  assert.equal(pluginPackages.verifyBuiltPackage(pkg, triple), join(dir, "dist"));
});

test("core bundle validation runs before bundling debug and release installers", () => {
  const config = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  assert.equal(config.build.beforeBundleCommand, "node scripts/check-core-plugin-bundles.mjs");
  const root = mkdtempSync(join(tmpdir(), "cadre-core-packaged-"));
  assert.throws(() => pluginPackages.verifyCorePluginBundles(root, "x86_64-pc-windows-msvc"), /missing core plugin packages/);
  for (const id of ["cadre.core", "cadre.git-panel", "cadre.github"]) {
    mkdirSync(join(root, id));
    writeFileSync(join(root, id, "manifest.json"), JSON.stringify({ id, contributions: [] }));
  }
  assert.doesNotThrow(() => pluginPackages.verifyCorePluginBundles(root, "x86_64-pc-windows-msvc"));
});

test("file-bearing contributions must declare usable entries", () => {
  for (const entry of [undefined, null, 7, ""]) {
    for (const kind of ["editor", "widget", "panelSection", "panelView"]) {
      assert.throws(() => missingFrameOutputs({ id: "a", contributions: [{ kind, entry }] }, "."), /frame entry/);
    }
    assert.throws(() => requiredServiceFiles({ id: "cadre.git-panel", contributions: [{ kind: "service", runtime: "node", entry }] }, "x86_64-pc-windows-msvc"), /service entry/);
  }
});

test("sharedModules lists the modules but not the tests, and refuses a missing or empty directory", () => {
  const root = mkdtempSync(join(tmpdir(), "cadre-pkg-shared-"));
  assert.throws(() => sharedModules(join(root, "absent")), /missing or holds no modules/);
  const dir = join(root, "unreal-shared");
  mkdirSync(dir);
  assert.throws(() => sharedModules(dir), /missing or holds no modules/, "an empty directory too");
  for (const name of ["runs.mjs", "runs.test.mjs", "test-support.mjs", "frame.ts", "engine.mjs"]) writeFileSync(join(dir, name), "");
  assert.deepEqual(sharedModules(dir), ["engine.mjs", "runs.mjs"]);
});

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

test("missingFrameOutputs names the frame a manifest declares but the package does not carry", () => {
  // The shape a concurrent build leaves: `<dir>/dist/manifest.json` present (written last) while a
  // peer's `rmSync(dist)` deleted a frame the manifest names.
  const manifest = { id: "a", contributions: [
    { kind: "editor", id: "a.editor", entry: "frame/a.editor.html" },
    { kind: "widget", id: "a.widget", entry: "frame/a.widget.html" },
    { kind: "service", id: "a.service", runtime: "node", entry: "service/service.mjs" },
    { kind: "theme", id: "a.theme" },
  ] };
  const dist = mkdtempSync(join(tmpdir(), "cadre-pkg-frames-"));
  mkdirSync(join(dist, "frame"), { recursive: true });
  writeFileSync(join(dist, "frame", "a.editor.html"), "<html/>");
  assert.deepEqual(missingFrameOutputs(manifest, dist), ["frame/a.widget.html"], "the theme and the service entry are not frames");
  writeFileSync(join(dist, "frame", "a.widget.html"), "<html/>");
  assert.deepEqual(missingFrameOutputs(manifest, dist), [], "both frames are there");
});

test("a package's skills and prompts are files it must carry, named by convention", () => {
  const manifest = { id: "a", contributions: [], skills: [{ name: "art" }], prompts: [{ name: "sprite" }] };
  assert.deepEqual(agentFiles(manifest), ["skills/art", "prompts/sprite.md"]);
  assert.deepEqual(agentFiles({ id: "b", contributions: [] }), [], "a manifest with neither names none");
  const dist = mkdtempSync(join(tmpdir(), "cadre-pkg-agent-"));
  assert.deepEqual(missingFrameOutputs(manifest, dist), ["skills/art", "prompts/sprite.md"]);
  mkdirSync(join(dist, "skills", "art"), { recursive: true });
  mkdirSync(join(dist, "prompts"), { recursive: true });
  writeFileSync(join(dist, "prompts", "sprite.md"), "Draw $ARGUMENTS.");
  assert.deepEqual(missingFrameOutputs(manifest, dist), []);
});

test("the reuse check reads the built manifest, not source, so stale output is not falsely refused", () => {
  // Reuse explicitly permits *stale* output, and source and the built manifest can disagree -- source
  // renamed a frame, say, after the last build. The built manifest is what the daemon reads, so it is
  // the one whose frames must exist: checking source would refuse a perfectly good package, and would
  // never check an entry the built manifest still names.
  const root = mkdtempSync(join(tmpdir(), "cadre-pkg-stale-"));
  const dir = join(root, "a");
  mkdirSync(join(dir, "dist", "frame"), { recursive: true });
  const pluginDist = join(root, "dist-plugin");
  mkdirSync(pluginDist, { recursive: true });
  const loader = Object.entries(FRAMES).find(([, spec]) => spec.loader === true)?.[0];
  writeFileSync(join(pluginDist, `${loader}.html`), "<html/>");

  // Source names `frame/new.html`; the built package (older, and allowed to be) has `frame/old.html`.
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id: "a", contributions: [{ kind: "editor", id: "a.editor", entry: "frame/new.html" }] }));
  const built = { id: "a", contributions: [{ kind: "editor", id: "a.editor", entry: "frame/old.html" }] };
  writeFileSync(join(dir, "dist", "manifest.json"), JSON.stringify(built));
  writeFileSync(join(dir, "dist", "frame", "old.html"), "<html/>");
  assert.deepEqual(pluginPackageReuseProblems(root, pluginDist), [], "the built package is whole; source's rename is irrelevant to reuse");

  // The reverse: the built manifest names a frame that is not there. It must be caught even though
  // source no longer mentions it at all.
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id: "a", contributions: [] }));
  writeFileSync(join(dir, "dist", "manifest.json"), JSON.stringify({ id: "a", contributions: [{ kind: "editor", id: "a.editor", entry: "frame/gone.html" }] }));
  assert.deepEqual(pluginPackageReuseProblems(root, pluginDist), ["a names a frame it did not build: frame/gone.html"]);

  // An unparseable built manifest is a package nothing can consume, so it must be rebuilt rather
  // than waved through by an existence check.
  writeFileSync(join(dir, "dist", "manifest.json"), "{ not json");
  const problems = pluginPackageReuseProblems(root, pluginDist);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^a has an unreadable manifest: /);

  // Valid JSON of the wrong **shape** must land the same way, not throw out of the call. `null`,
  // `{}` and `{"contributions":null}` all parse and all break `missingFrameOutputs` on
  // `manifest.contributions`, and this function runs in the test global setup *before* its build
  // fallback -- so a throw here would abort the whole suite on a manifest the build would replace.
  for (const shape of ["null", "{}", '{"contributions":null}', '{"contributions":"x"}']) {
    writeFileSync(join(dir, "dist", "manifest.json"), shape);
    const shapeProblems = pluginPackageReuseProblems(root, pluginDist);
    assert.equal(shapeProblems.length, 1, `${shape} must be one reuse problem, not a throw`);
    assert.match(shapeProblems[0], /^a has an unreadable manifest: /, `${shape} is reported as unreadable`);
  }
});

test("a build killed mid-run leaves a dist/ with no manifest, which the reuse check refuses", () => {
  // The crash half of "a half-written dist", and not a race: `manifest.json` is written last, so a
  // build killed between frames leaves a `dist/` with content and no manifest. `listPackages` (and
  // `pack-sidecar.mjs`, and the daemon) treat that as not a package at all -- the same rule the
  // concurrency fix leans on, checked here so it cannot regress without a test noticing.
  const root = mkdtempSync(join(tmpdir(), "cadre-pkg-crashed-"));
  const dir = join(root, "b");
  mkdirSync(join(dir, "dist", "frame"), { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id: "b", contributions: [] }));
  writeFileSync(join(dir, "dist", "frame", "b.editor.html"), "<html/>"); // frames written, manifest not
  const pluginDist = join(root, "dist-plugin");
  mkdirSync(pluginDist, { recursive: true });
  writeFileSync(join(pluginDist, "plugin-frame-loader.html"), "<html/>");

  assert.ok(!existsSync(join(dir, "dist", "manifest.json")), "the manifest was never written");
  assert.deepEqual(pluginPackageReuseProblems(root, pluginDist), ["b is not built"], "so it is not a package to reuse");
});


test("game design runtime boards run through the generated standalone service package", t => {
  // Node resolves module URLs through macOS /var -> /private/var; use the same canonical entry path.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cadre-runtime-package-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = new URL("../../../plugins/game-design/", import.meta.url);
  const pkg = JSON.parse(readFileSync(new URL("package.json", source)));
  for (const name of pkg.files.filter(name => name.endsWith(".mjs") || name.replace(/\/+$/, "") === "motions")) {
    cpSync(new URL(name, source), join(dir, name), { recursive: true });
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  const manifest = { id: "cadre.game-design", contributions: [{ kind: "service", runtime: "node", entry: "service/service.mjs" }] };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  buildPackage({ id: manifest.id, dir, manifest }, inferredHostTriple());
  writeFileSync(join(dir, ".cadre-game.json"), JSON.stringify({ version: 1, id: "packaged", title: "Game", engine: "web", notes: "NOTES.md", references: [] }));
  const result = spawnSync(process.execPath, [join(dir, "dist/service/service.mjs")], { cwd: tmpdir(), input: encodeFrame({ id: "1", op: "boards.read", workspace: dir, can_write: false, body: { params: {} } }), timeout: 5000 });
  assert.equal(result.status, 0, result.stderr?.toString());
  assert.ok(result.stdout.length >= 8, "packaged service must answer the framed read");
  const length = result.stdout.readUInt32BE(0);
  assert.equal(JSON.parse(result.stdout.subarray(8, 8 + length)).ok.value.gameId, "packaged");
});

test("nativeBinaryEntries collects native binaries from both service and agentProvider contributions", () => {
  assert.deepEqual(
    pluginPackages.nativeBinaryEntries({
      id: "cadre.claude",
      contributions: [
        {
          kind: "agentProvider",
          id: "cadre.claude.provider",
          provider: {
            drivers: [
              { id: "claude", kind: "session", runtime: "native", entry: "bin/cadre-provider-claude" },
              { id: "claude-pty", kind: "session" },
            ],
          },
        },
        { kind: "service", runtime: "native", entry: "bin/cadre-plugin-helper" },
        { kind: "service", runtime: "node", entry: "service/service.mjs" },
      ],
    }),
    ["bin/cadre-provider-claude", "bin/cadre-plugin-helper"],
  );
  for (const badEntry of ["bin/../evil", "bin/foo:bar", "other/bin", ""]) {
    assert.throws(
      () =>
        pluginPackages.nativeBinaryEntries({
          id: "cadre.bad",
          contributions: [
            {
              kind: "agentProvider",
              id: "cadre.bad.provider",
              provider: { drivers: [{ id: "bad", kind: "session", runtime: "native", entry: badEntry }] },
            },
          ],
        }),
      /cadre\.bad/,
    );
  }
});

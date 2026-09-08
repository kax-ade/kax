# Plugin Packages — Plan 2: install paths and the Store

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person installs a plugin from an archive on disk or a URL, uninstalls it, and sees the install/uninstall state in the Plugin Store; the daemon owns the whole lifecycle under `~/.cadre/plugins/`; `cadre plugin pack|install|list` exist.

**Architecture:** Spec `docs/superpowers/specs/2026-09-08-plugin-packages-design.md` §2.2, §2.3 (`install`/`uninstall`), §2.5 (`pick_plugin_archive`), §3.5 (Store without the catalog), §4.4 (`pack`, `install`, `list`). Plan 1 (`docs/superpowers/plans/2026-09-08-plugin-packages-1-loader.md`, merged into this branch) built the roster loader, the generic Node router, `asset.read`, and the loader frame; this plan adds the write half: `crates/cadred/src/plugins/install.rs` (fetch → verify → unpack → validate → publish → settle), two commands, the Tauri file-pick command, the Store's install/uninstall UI, and three CLI verbs. Registry sources, the catalog and updates are plan 3.

**Tech Stack:** as plan 1, plus `tar`/`flate2`/`zip` (already dependencies of `cadred`) for unpacking on every platform, `sha2` for digests, `tauri-plugin-dialog` (registered; no page permission) for the open dialog, clap for the CLI verbs.

**Working rules:** identical to plan 1's (worktree only; CRLF; signed commits; no `git stash`; `-p cadred` cargo while iterating; `CADRE_PLUGIN_PACKAGES=reuse` for client tests once packages are built; run e2e on your own vite port).

**Amendments carried from plan 1's review threads (binding):**
- `runtime` is `node | daemon`; a `daemon` service in a package must have a compiled-in router registered under that id, else install refuses.
- `PluginsShared::attach_node_services` is additive today (first-wins, no removal). This plan adds `replace_service` / `detach_service` so an install/uninstall swaps or removes the router; `attach_node_services` stays for boot.
- `installed.json` is updated only through `paths::update_installed_plugins` (read-modify-write under the plugin lock).
- The client's `MachinePluginsSnapshot` gains `installing` (deferred from plan 1 Task 15).
- A `path` source may name **an archive or an unpacked package directory** (spec §2.2 said archive; a directory install is what `cadre plugin install ./plugins/x/dist` and the e2e fixture need, and it costs one `cpSync`). Record this in the spec as a plan-2 amendment.
- Refusal messages that travel to a relay caller must not include absolute daemon paths beyond the package-relative name (a remote collaborator learns the state dir otherwise); the local socket may be more specific.

**Amendments from reconciling with `origin/main` #645 (`96d46844`, the app-wide installed layer) — binding:**
- **`icon` on the manifest is `{ glyph, tone }`, upstream's client-bundled art; the package's icon *file* is a daemon-discovered roster field `MachinePluginState.iconFile`.** Nothing declares the file: the daemon reports the name it actually saw at the package root, so a third-party manifest cannot claim a file that is not on disk. `pluginIcon.tsx` prefers the declared glyph, then `iconFile` as a blob `<img>`, then the contribution-kind fallback. Nothing in this plan changes that; an installed package that ships no `icon.*` and declares no glyph gets the kind fallback, which is a fine outcome and needs no install-time refusal.
- **"Install"/"Uninstall" in the Store already mean upstream's app-wide layer** — recording the plugin in `installedPlugins`, not putting files on a machine. So this plan's *package* verbs must be labelled distinctly, and Task 6's labels change accordingly: the buttons are **Add from file…** / **Add from URL…** (not "Install…"), and removing a package is **Delete package** (with "Delete from this machine" in the confirmation), leaving upstream's Install/Uninstall untouched beside them. Revert-to-bundled keeps its name. Every i18n key below follows the same split; do not reuse `workspace.pluginStore.install*`.
- **A newly added package must be recorded in the app-wide installed set too, or nothing is offered.** Upstream's rule is that a contribution is offerable iff the plugin is installed app-wide *and* enabled on the machine; the daemon's install sets only the machine bit. So Task 6's success path also calls upstream's `setPluginInstalled(pluginId, true)` after the daemon confirms, and Task 8's e2e asserts the contribution actually appears (which is the assertion that would have caught this).
- **`MachinePluginBroken.directory` is root-relative, not absolute.** Codex raised (plan 1, chunk 1a #9) that the field ships the daemon's absolute paths to every relay role, leaking the username and checkout layout; my decision is to send the path *relative to the plugins root* (`<id>/<version>`, or the bundled directory's name) to every role rather than gating the field by role. Task 3's `uninstall { directory }` therefore resolves the value against the plugins root and refuses any segment that is not a plain path segment — which also removes the containment check on a caller-supplied absolute path, so the command gets simpler, not harder. Plan 1 left the field absolute; **Task 3 changes it**, and the spec §2.1 sentence changes with it.

---

## File structure

**New**
- `crates/cadred/src/plugins/install.rs` — `InstallSource`, `InstallOutcome`, `install()`, `uninstall()`, staging/publish, per-id coalescing
- `crates/cadred/src/plugins/unpack.rs` — `unpack_archive(bytes|path, into)` for `.tgz`/`.tar.gz`/`.zip` on every platform, refusing `..`, absolute paths and symlinks; moved out of `node_runtime.rs` (which keeps calling it)
- `crates/cadred/tests/fixtures/plugin-packages/` — a tiny fixture package (`hello-frame`) as a directory; tests archive it on the fly
- `packages/client/src-tauri/src/plugin_archive.rs` — `pick_plugin_archive` command
- `packages/client/src/components/workspacePages/PluginInstallDialog.tsx` (+ test) — the confirmation dialog
- `packages/client/src/components/workspacePages/pluginInstallSources.ts` (+ test) — pure helpers: source → dialog fields, URL validation, file-pick availability
- `crates/cadre-cli/src/verbs/plugin_verb.rs` — `pack`, `install`, `list`
- `packages/client/e2e/plugin-install.spec.ts` — install a fixture package through the real daemon
- `packages/client/e2e/fixtures/plugin-packages/hello-frame/` — the same fixture for e2e (or reuse the crate's via a relative path)

**Modified**
- `packages/protocol/src/plugins.ts`, `commands.ts`; regenerated artifacts; `crates/cadre-protocol/src/generated.rs`
- `crates/cadred/src/plugins/mod.rs` (`PluginsShared`: `replace_service`, `detach_service`, `installing()`, `answer_install`, `answer_uninstall`; relay arms), `host.rs`, `node_runtime.rs` (use `unpack.rs`), `paths.rs` (nothing new expected)
- `packages/transport/src/multi-machine.ts` (+ test) — route the two commands by machine, never broadcast
- `packages/client/src/store/controller.ts` (+ tests), `store.ts`/`context.ts` (`pluginsInstalling`), `PluginStorePage.tsx` (+ test), i18n catalogs, `src/tauri/*` (the invoke wrapper for `pick_plugin_archive`)
- `packages/client/src-tauri/src/main.rs` (register the command), `capabilities/default.json` description (no permission granted)
- `crates/cadre-cli/src/cli.rs`, `verbs/mod.rs`
- `docs/superpowers/specs/2026-09-08-plugin-packages-design.md` (§2.2 directory-source amendment)

---

### Task 1: Protocol — `machine.plugins.install`, `machine.plugins.uninstall`, `installing`

**Files:** `packages/protocol/src/plugins.ts`, `commands.ts`, `plugins.test.ts`; regenerate.

- [ ] Tests first (append to `plugins.test.ts`): `MachinePluginsInstallCmd` accepts `{ kind: "url", url: "https://x/y.tgz" }`, `{ kind: "path", path: "C:/x/y.tgz" }`, `{ kind: "registry", registry: "https://r", pluginId: "a", version: "1.0.0" }`; refuses `{ kind: "url", url: "ftp://…" }`, a `registry` source with a bad version, an unknown `kind`; `PluginPackageDirectory` accepts `"hello-frame/1.0.0"` and refuses `"../x"`, `"/abs"`, `"C:/abs"`, `"a//b"`, `"a/../b"`, `".hidden"`; `MachinePluginsUninstallCmd` accepts `{ pluginId }` or `{ directory }` but refuses both/neither (use a `superRefine`-free shape: two named exports `MachinePluginsUninstallByIdCmd`/`…ByDirectoryCmd`? No — one command with both optional and a `validateUninstall()` function beside it, like `validatePluginManifest`, since the schema fence makes refinements expensive; test the function).
- [ ] Schemas:
```ts
export const PluginInstallSourceRegistry = z.object({ kind: z.literal("registry"), registry: z.string().url().max(2048), pluginId: PluginId, version: PluginVersion });
export const PluginInstallSourceUrl = z.object({ kind: z.literal("url"), url: z.string().url().max(2048).regex(/^https?:\/\//) });
export const PluginInstallSourcePath = z.object({ kind: z.literal("path"), path: z.string().min(1).max(4096) });
export const PluginInstallRequest = z.discriminatedUnion("kind", [PluginInstallSourceRegistry, PluginInstallSourceUrl, PluginInstallSourcePath]);
export const MachinePluginsInstallCmd = z.object({ type: z.literal("machine.plugins.install"), machineId: MachineId, source: PluginInstallRequest, requestId: RequestId });
/**
 * Remove an installed package by id, or by the root-relative `directory` the roster reported for a
 * broken package. Exactly one of the two. The directory is relative to the daemon's plugins root and
 * is a sequence of plain path segments -- never absolute, never `..` -- so a caller cannot name a
 * place outside it and the daemon has no absolute path to leak back. See `PluginPackageDirectory`.
 */
export const PluginPackageDirectory = z.string().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/);
export const MachinePluginsUninstallCmd = z.object({ type: z.literal("machine.plugins.uninstall"), machineId: MachineId, pluginId: PluginId.optional(), directory: PluginPackageDirectory.optional(), requestId: RequestId });
export function validateUninstall(cmd): string[]
```
  Register both in `ClientCommand` (plugin block, "Additive" comment). `MachinePluginsResult.installing` already exists.
- [ ] `pnpm --filter @cadre/protocol generate`; `cargo run -p cadre-protocol --bin generate`; census pins; `pnpm --filter @cadre/protocol test`; `pnpm --filter @cadre/protocol build`; `cargo build -p cadred` (fix exhaustive matches minimally); `tsc -b --force` in client/transport — add the two `case`s to `multi-machine.ts`'s machine-addressed block now (the `default:` arm's type guard requires it), with the same no-broadcast comment the `machine.node.install` case carries, and the test line.
- [ ] Commit: `feat(protocol): describe installing and uninstalling a plugin package`.

### Task 2: `unpack.rs` — one archive unpacker for every platform

**Files:** create `crates/cadred/src/plugins/unpack.rs`; modify `node_runtime.rs` to call it; tests.

- [ ] Tests: build a `.tar.gz` and a `.zip` in a temp dir with `tar::Builder`+`flate2::GzEncoder` and `zip::ZipWriter` containing `manifest.json`, `frame/a.html`, `service/s.mjs`; `unpack_archive(&bytes, kind, &into)` yields the same tree on **this** platform for both kinds; an entry `../escape` → `Err` and nothing written outside; an absolute entry → `Err`; a symlink entry (tar `EntryType::Symlink`; zip external attrs with `S_IFLNK`) → `Err("symlinks are not allowed in a plugin package")`; total unpacked bytes over `MAX_UNPACKED_BYTES = 512 MiB` → `Err` (test with a small cap injected); `ArchiveKind::detect(name_or_bytes)` recognises `.tgz`/`.tar.gz`/`.zip` by extension and by magic (`1f 8b`, `50 4b`).
- [ ] Implement: `pub enum ArchiveKind { TarGz, Zip }`, `detect(path: &Path, head: &[u8]) -> Option<ArchiveKind>`, `pub fn unpack_archive(bytes: &[u8], kind: ArchiveKind, into: &Path, cap: u64) -> Result<u64 /*bytes written*/, String>`. Tar: iterate entries, check `entry.header().entry_type()` is `Regular` or `Directory` (refuse everything else, including hard links), check `entry.path()` components are all `Normal`, write via `entry.unpack_in(into)`. Zip: iterate, refuse names with `..`/absolute/`\`, refuse `external_attributes` marking a symlink (`(attrs >> 16) & 0o170000 == 0o120000`), refuse absurd `size`, write files/dirs. Every write counts against `cap`. Move `node_runtime.rs`'s `unpack_tar_gz`/`unpack_zip` to call this (its callers unchanged; the `zip` dependency is already unconditional since plan 1).
- [ ] `cargo test -p cadred --lib plugins::unpack` + `node_runtime` tests → green. Commit: `refactor(cadred): one archive unpacker that refuses escapes and symlinks`.

### Task 3: `install.rs` — fetch, verify, unpack, validate, publish, settle

**Files:** create `crates/cadred/src/plugins/install.rs`; modify `plugins/mod.rs` (`PluginsShared::{replace_service, detach_service, installing, install, uninstall}`), `paths.rs` only if a helper is missing.

- [ ] Tests (in `install.rs`, using `test_support::fixture` roots and the `hello-frame` fixture directory `crates/cadred/tests/fixtures/plugin-packages/hello-frame/` — create it: `manifest.json` (`id: "hello-frame"`, version `1.0.0`, engines `*`, one editor `frame/hello-frame.editor.html`, `scope { min: "project", max: "session" }`), `icon.svg`, `frame/hello-frame.editor.html` with one inline module):
  1. `install(Path(<tgz of fixture>))` → package under `plugins/hello-frame/1.0.0/`, `installed.json` record `{ source: "path", version, platform: <this>, installedAt }`, enabled bit set, staging dir gone, `roster().packages["hello-frame"]` present.
  2. The same from a `.zip`; the same from a **directory** path (copied).
  3. `install(Url(...))` over a fake `Downloader` (reuse `node_runtime::Downloader`) serving the tgz → same result with `source: "url"`, `url` recorded **without userinfo/query** (`https://user:pw@h/p.tgz?sig=1` → `https://h/p.tgz`).
  4. A second install of a newer version replaces the directory and the record; the old version directory is removed; a bundled twin becomes `shadowed`.
  5. Refusals, each leaving no staging dir and the roster unchanged: manifest missing a named file; `engines.cadre` unmet; a `daemon` runtime with no router registered under that id (`"this build has no daemon service for <id>"`); an id/version pair whose id fails `PluginId`; an archive over `MAX_ARCHIVE_BYTES = 256 MiB` (inject a small cap); an unknown archive kind; a `path` that does not exist.
  6. Two concurrent installs of the same id coalesce (the second awaits the first's outcome; `installing()` lists the id while in flight and not after).
  7. `uninstall(Id("hello-frame"))` → directory and record gone, enable bit cleared, roster lacks it; `uninstall(Id(<bundled id>))` → only the enable bit clears, files untouched, refusal message none; `uninstall(Directory("<id>/<version>"))` for a planted broken package removes it; a `directory` that resolves outside the plugins root is refused **and** so is one whose canonicalized target leaves the root (a planted directory symlink — the segment grammar stops `..`, the canonical check stops the symlink).
  9. `MachinePluginBroken.directory` is now root-relative: a planted orphan directory reports `"<id>/<version>"`, a broken bundled package reports its directory name, and **no** broken entry contains the state dir or a drive letter (assert `!contains(':')` and `!starts_with('/')` over every entry). Amend plan 1's assertion that broken directories start with the plugins dir — it is the assertion this replaces.
  8. A node-service package (fixture variant with `service/service.mjs` + `methods`) attaches a `node_service::Router` on install (`shared.service(id).is_some()`), swaps it on upgrade (`Arc::ptr_eq` differs), detaches on uninstall.
- [ ] Implement:
```rust
pub enum InstallSource { Registry { registry: String, plugin_id: String, version: String }, Url(String), Path(PathBuf) }
pub struct InstallOutcome { pub plugin_id: String, pub version: String, pub replaced: Option<String> }
impl PluginsShared {
    pub async fn install(self: &Arc<Self>, source: InstallSource, deps: &InstallDeps) -> Result<InstallOutcome, String>
    pub async fn uninstall(self: &Arc<Self>, target: UninstallTarget) -> Result<(), String>
    pub fn installing(&self) -> Vec<String>
    pub fn replace_service(&self, id, service)      // swap, settling the old one (set_enabled(false) → generation bump)
    pub fn detach_service(&self, id)                // settle + remove
}
pub struct InstallDeps { pub downloader: Arc<dyn Downloader>, pub authorizer: Arc<dyn Fn() -> StudioAuthorizer + Send + Sync>, pub node_runtime: Arc<NodeRuntimeStore>, pub platform: String /* "<os>-<cpu>" */ }
```
  Steps exactly as spec §2.2: fetch (`Registry` → **refused in this plan** with "registry installs arrive with the catalog" — plan 3 fills it; `Url` → `downloader.fetch(url, MAX_ARCHIVE_BYTES)` after checking scheme http(s); `Path` → file bytes, or directory → copy tree); detect kind; `unpack_archive` into `<plugins_dir>/.staging-<pid>-<ms>/` (`spawn_blocking`); `packages::read_manifest` + `engine_admits` + `validate_package` + `validatePluginManifest`'s node rule (already in `validate_package`); daemon runtime → `self.service(id).is_some()` else refuse; publish: `remove_dir_all(target)` if present → `rename(staging, plugin_package_dir(id, version))`; `update_installed_plugins` inserting the record (`url` scrubbed of userinfo/query); remove the previously installed version's directory when different; service: node → build `node_service::Router` via the same locator/authorizer `attach_node_services` uses and `replace_service`; then `set_plugin_enabled(true)`; bump revision + broadcast `machine.plugins.result` (reuse `answer_roster`'s broadcast path — factor a `broadcast_roster()`); on any error after staging exists → `remove_dir_all(staging)`. Coalescing: `installing: Mutex<BTreeMap<String, Arc<Notify>>>`. `uninstall`: bundled → `set_plugin_enabled(false)` only; installed → `detach_service`, `set_plugin_enabled(false)`, `update_installed_plugins` removing the record, `remove_dir_all(dir)`; `Directory(rel)` → join `rel` onto the plugins root (the schema already guarantees plain segments), canonicalize, require `starts_with(canonical plugins_dir)` so a planted symlink cannot walk out, remove; broadcast. Also change `packages::load_roster` to report `MachinePluginBroken.directory` root-relative (`strip_prefix(plugins_root)`, `/`-joined) and the duplicate-id reason to name the other package's id rather than its path — the same change the refusal-message rule above asks for.
- [ ] `cargo test -p cadred --lib plugins::install` → green; whole `--lib` green (the two Windows-only gear_zero_sync failures excepted). Commit: `feat(cadred): install and uninstall plugin packages under ~/.cadre/plugins`.

### Task 4: The two commands on both surfaces, `installing` in the roster

**Files:** `plugins/mod.rs` (`answer_install`/`answer_uninstall`, relay arms, `addressed_machine`, `result()` fills `installing`), `host.rs` (local arms, spawned), `daemon.rs` (build `InstallDeps` once and hand it to `PluginsShared::set_install_deps`).

- [ ] Tests in `plugins/mod.rs`: local socket install from a fixture tgz path → `machine.plugins.result` reply with the new package and an uncorrelated broadcast; a refusal answers the out-of-band error with the reason; relay: `owner` installs, `mate` is refused with "only the machine's owner can install a plugin", stranger falls through; `installing` shows the id in a roster read taken mid-install (use a `Downloader` that blocks on a `Notify`); uninstall by owner over relay; the machine fence applies to both commands.
- [ ] Implement `answer_install(may_write, cmd) -> Answered` and `answer_uninstall` (async, spawned by both hosts, following `answer_node`'s two-copy broadcast pattern). `result()` fills `installing: Some(self.installing())`. Commit: `feat(cadred): answer machine.plugins.install and .uninstall on both surfaces`.

### Task 5: Tauri — `pick_plugin_archive`

**Files:** create `packages/client/src-tauri/src/plugin_archive.rs`; modify `main.rs` (`generate_handler!`), `capabilities/default.json` (description only); client `src/tauri/pluginArchive.ts` (+ test) wrapping `invoke("pick_plugin_archive")` and returning `string | null`, absent outside Tauri.

- [ ] Rust: `pub fn pick_plugin_archive(app: &AppHandle) -> Option<String>` — `app.dialog().file().add_filter("Plugin package", &["tgz", "gz", "zip"]).blocking_pick_file()` → path string; a `#[tauri::command] fn pick_plugin_archive(app: AppHandle) -> Option<String>`. Header comment on the `save_recovery_kit` pattern (reads nothing, returns a path the daemon reads). Unit test the filter list/extension mapping if any pure part exists; the dialog itself is untestable headless — say so.
- [ ] Client: `pickPluginArchive(): Promise<string | null>` returning `null` when `window.__TAURI_INTERNALS__` is absent (check how other invokes detect Tauri); test both branches with a mocked `invoke`.
- [ ] `cargo test` in `src-tauri` (paths tests still green); `cargo build` there. Commit: `feat(desktop): let the person pick a plugin archive without reading it in the page`.

### Task 6: Controller + Store — Install from file / URL, Uninstall, Revert, installing state, confirmation dialog

**Files:** `controller.ts` (+ `controller.plugins.test.ts`), `store.ts`/`context.ts` (`pluginsInstalling: string[]`), `PluginStorePage.tsx` (+ test), new `PluginInstallDialog.tsx` (+ test), `pluginInstallSources.ts` (+ test), i18n en + zh-CN.

- [ ] Controller: `installMachinePlugin(machineId, source: PluginInstallRequestMsg)` and `uninstallMachinePlugin(machineId, target: { pluginId } | { directory })` via the `askPlugins` correlator with a 15-minute timeout for install (downloads); `MachinePluginsSnapshot.installing` (default `[]`) → `MachineRow.pluginsInstalling`, stripped on clear. Tests: both commands sent with the right shape; refusal surfaces as the correlator's rejection; `installing` lands on the row.
- [ ] `pluginInstallSources.ts`: `describeSource(source) -> { label, detail }`, `parseInstallUrl(text) -> { ok: true, url } | { ok: false, reason }` (http/https only, trims), `canInstallFromFile(machineIsLocal, inTauri)`.
- [ ] `PluginInstallDialog.tsx`: props `{ source, manifest?: PluginManifestMsg, onConfirm, onCancel }`. Shows name (or the archive/URL when the manifest is not yet known — it is not, before install; the dialog confirms the *source* and the *permissions the daemon will grant*: since the manifest is only read by the daemon, the dialog shows the source and the fixed sentence "This release grants every permission a plugin declares; a service runs with the same access as the daemon." plus a link to the spec-mandated wording). Buttons Install / Cancel. Test: renders source details, the sentence, and calls `onConfirm` with the source.
- [ ] `PluginStorePage.tsx`: two buttons beside the search box — ***Add from file…*** (only when the target machine is the local one and `canInstallFromFile`) → `pickPluginArchive()` → dialog → `installMachinePlugin(machineId, { kind: "path", path })`; ***Add from URL…*** → a small prompt (input + Add) → `parseInstallUrl` → dialog → `{ kind: "url", url }`. On success, also record the app layer (`setPluginInstalled(id, true)`, upstream's seam) or the plugin is on the machine and offered nowhere. Package cards: ***Delete package*** for `source !== "bundled"` (calls `uninstallMachinePlugin({ pluginId })`, confirmation says "Delete from this machine"); **Revert to bundled** when `shadowed` is set (= delete by id, the bundled twin reappears). Upstream's **Install**/**Uninstall** (the app-wide layer) and the per-machine switch stay exactly as they are, beside these. *Not loaded* rows gain ***Delete*** → `uninstallMachinePlugin({ directory })`. A plugin in `pluginsInstalling` shows a spinner and disabled actions. Every refusal → the page's existing error toast/alert pattern. New i18n keys under `workspace.pluginStore.package*` in both catalogs — never reuse `…install*`, which upstream spends on the app layer.
- [ ] Tests (`PluginStorePage.test.tsx`): *Add from file…* hidden when not Tauri / not local; the URL flow validates and sends; *Delete package* sends by id and *Delete* on a Not-loaded row sends by directory; a successful add records the app layer too; the installing spinner; *Revert to bundled* visible only with `shadowed`; upstream's Install/Uninstall and per-machine switch still send what they sent before (the regression this naming split exists to prevent). `vitest run src/components/workspacePages src/store/controller.plugins.test.ts` green; `tsc -b --force` clean.
- [ ] Commit: `feat(desktop): install a plugin from a file or a URL in the Plugin Store`.

### Task 7: CLI — `cadre plugin pack | install | list`

**Files:** `crates/cadre-cli/src/cli.rs` (`Command::Plugin { verb: PluginVerb }`), create `verbs/plugin_verb.rs`, `verbs/mod.rs`; tests in `plugin_verb.rs`.

- [ ] `pack <dir> [--out <file>]`: read `<dir>/manifest.json` through `cadre_protocol` types (the CLI links `cadred`, so `cadred::plugins::packages::{read_manifest, validate_package}` are usable), validate, `tar` + `gzip` the directory into `<id>-<version>.tgz` (or `--out`), print the path and sha256. Test: packs the `hello-frame` fixture; refuses a dir missing a named file; the archive round-trips through `unpack_archive`.
- [ ] `install <archive|url|dir> [--machine <id>] [--url <daemon url>]`: connect a `TransportClient` to the local daemon (as `spawn_verb.rs` does), send `machine.plugins.install` with `path` (absolute) or `url`, await the correlated `machine.plugins.result` (or the error event), print `installed <id> <version>`. `--machine` over relay is plan 3's `attach`-style plumbing — accept the flag but refuse with "remote installs arrive with the registry" for now, documented. Test over the in-process daemon harness the other verbs' tests use (grep `start_daemon` in `crates/cadre-cli` tests), or a fake `TransportClient` if that is the established pattern.
- [ ] `list`: send `machine.plugins.read`, print `id  version  source  enabled` rows sorted by id. Test with a fake reply.
- [ ] `argv.rs` in the Tauri shell must stay untouched (none of these is app-launched). Commit: `feat(cli): pack, install and list plugin packages`.

### Task 8: e2e — install a package through the real daemon, and the Store's actions

**Files:** create `packages/client/e2e/plugin-install.spec.ts` (`test.describe.serial`), `e2e/fixtures/plugin-packages/hello-frame/` (or reference the crate fixture); a scenario for the Store's install dialog (`scenarios/registry.tsx`, `plugin-store-install-dialog`).

- [ ] Real daemon: with the built `cadre` binary, `cadre plugin pack` the fixture into a temp tgz (or pack with Node's `tar` via `pnpm exec`… prefer the CLI — it dogfoods Task 7), then in the app (real-daemon scenario as `plugin-real-daemon.spec.ts` uses) send `machine.plugins.install` with `{ kind: "path", path }` through the page's engine (the Store's URL/file flows need Tauri or a URL — for the real-daemon spec, drive `installMachinePlugin` via the test hook the scenarios expose, or serve the tgz from the vite server and use the URL flow); assert the roster shows `hello-frame` with `source: "path"` (or `url`), the sidebar gains its editor **(which needs the app-wide installed set seeded as well — assert the contribution is actually offered, not merely present in the roster)**, opening it reaches `[data-cadre-plugin-document="loaded"]`, and the frame's content renders; then *Delete package* → the sidebar entry disappears and the roster lacks the id. Also: a broken directory planted under the daemon's `plugins/` appears under *Not loaded*, its reported `directory` is root-relative, and *Delete* removes it.
- [ ] Scenario spec: the install dialog renders the sentence and buttons; `Install from URL…` validates a bad URL inline.
- [ ] Run the two specs + `csp plugin-editor plugin-store-layout` on your own port. Commit: `test(desktop): install and uninstall a plugin package end to end`.

### Task 9: Spec amendment, docs, full verification, review gate, PR (held unmerged)

- [ ] Spec §2.2: add the directory-source sentence; §2.1: `broken[].directory` is root-relative; §1.2/§3.4: `icon` is upstream's `{glyph, tone}` and the package's icon file is the daemon-discovered `iconFile`, with the three-step precedence; §3.5: the install confirmation shows the source and the permission sentence (the manifest is read by the daemon), and the Store's package verbs are named apart from upstream's app-layer Install/Uninstall. `.apm/instructions/20-gui.instructions.md`: one line on `cadre plugin install <dir>` for developers; `apm compile -t claude,codex --force-instructions`.
- [ ] Every suite as plan 1 Task 18 Step 1; leftover grep; own review; Codex over the diff `plan1-head...HEAD` in two chunks (Rust install/unpack; client store/controller/CLI); triage; fixes; push; `gh pr create` against `main` with the review route, known non-green, and **"Held unmerged at the author's request."**; do not merge.

## Self-review against the spec (plan 2 scope)
- §2.2 install steps 1–4, coalescing, owner-only — Tasks 3, 4. `registry` source fetch — plan 3 (refused here by name).
- §2.3 `install`/`uninstall` commands, `installing` — Tasks 1, 4. `uninstall { directory }` for *Not loaded* rows — Task 1/3/6 (spec §2.1 promised Uninstall there).
- §2.5 `pick_plugin_archive` — Task 5.
- §3.5 Installed list actions, install-from-file/URL, confirmation dialog, installing state — Task 6. Catalog/updates — plan 3.
- §4.4 `pack`, `install`, `list` — Task 7; `publish` — plan 3.
- §6 tests: Rust install/uninstall/unpack; TS controller/Store; e2e real-daemon install — Tasks 2–4, 6, 8.

# Plugin packages: install from file, URL and the registry

**Date:** 2026-09-08
**Components:** `protocol`, `cadred`, `desktop`, `cli`, `registry` (new, `services/api/cmd/cadre-registry`)
**Status:** approved (design); delivery in three plans, PRs opened but held unmerged

## Problem

Every plugin is compiled into the app. `crates/cadred/src/plugins.rs:43-59` `include_str!`s six
manifests; `packages/client/src/workbench/pluginBundles.ts:70-77` maps each `(plugin, contribution)`
to a frame HTML that `vite.plugin.config.ts` inlined into the client bundle; the two Node services are
Tauri resources under `CADRE_PLUGIN_ROOT`; each service has a hand-written Rust router; icons,
sandbox tokens and host bridges are per-plugin tables in the client. Six places know the roster by
name, and the Plugin Store says so: *"the roster the daemon reports **is** the catalog."* The only
runtime-variable state is the enable bit in `~/.cadre/plugins.json`.

The goal is the VS Code shape: a plugin is a **package** — an archive with a manifest at its root —
that one code path installs whether it came from a file on disk, a URL, or a registry, and the
bundled plugins are packages too, pre-installed, so the built-ins exercise the same loader as a
download. Decisions taken in the brainstorm, in order:

1. **Open ecosystem** — anyone may author a package and install it from any zip or URL.
2. **One official registry**, a separate microservice. Relays are self-hostable and many; the
   registry is one, so it is its own binary and container rather than a route on either.
3. **Permissions are deferred.** This release grants every declared permission; a service runs as
   the daemon's user exactly as today. `permissions` stays in the manifest and is shown on the
   install screen so that enforcing it later is a policy change, not a format change. The spec says
   this plainly wherever it matters.
4. **Built-ins become packages.** The six hard-coded tables collapse into one loader; some
   built-ins will later leave the bundle entirely.
5. Ids are namespaced `publisher.name`; publishers are CADRE accounts; integrity is a sha256 the
   registry records and the daemon verifies; the target machine's daemon downloads; install from
   file is local-path based; updates are surfaced, never automatic; `engines.cadre` gates
   compatibility; the manifest names an icon file; `cadre plugin pack|publish` exist but nothing
   is published to npm (the frame SDK stays internal); archives live in the dev stack's MinIO;
   publishers can yank and unpublish, an admin can do so for anyone; one registry URL at a time.

## What VS Code does and what is copied

A VSIX is a zip with a manifest at the root; install is unzip into
`~/.vscode/extensions/<publisher>.<name>-<version>/` plus a metadata line; built-ins use the same
format in a different directory; the marketplace is a query API returning versions and asset URLs;
`engines.vscode` is a compatibility range; extension code runs in a separate host process. The
packaging, directory layout, built-ins-as-packages, compatibility range and marketplace shape are
copied. The trust model is **not**: VS Code runs extension code with full Node and API access,
whereas a CADRE frame stays `sandbox="allow-scripts"` with no same origin, MessagePort-only. The
one place this design widens the frame policy is §3.3, and it explains the widening.

## 1. The package

### 1.1 Layout

```
<archive root>/
  manifest.json                 required — PluginManifest, §1.2
  icon.png | icon.svg           optional — named by manifest.icon
  frame/<contribution>.html     one per editor/widget contribution — manifest entry; a
                                self-contained document (inline module scripts, inline styles,
                                data: assets, no <script src>) — exactly what
                                vite.plugin.config.ts builds today
  service/                      present when a service contribution names an entry
    service.mjs                 manifest service.entry
    node_modules/               hoisted, --prod, platform-specific where native
  LICENSE, README.md            optional, not read
```

An archive is a **`.tgz`** (gzip tar) or a **`.zip`**; the daemon accepts both on every platform
(`zip` leaves `[target.'cfg(windows)']` in `crates/cadred/Cargo.toml`). `cadre plugin pack` emits
`.tgz`. Paths inside the archive are relative, may not contain `..` or be absolute, and a symlink is
refused rather than followed — the `tar` crate already enforces this for tar; the zip unpacker does
the same check by hand.

A package that carries a native Node module (`sharp` in Asset Studio) is **platform-specific**: a
published version has one asset per platform it supports, named `<os>-<cpu>` from
`{win32,darwin,linux}-{x64,arm64}` (the vocabulary `pack-sidecar.mjs:218-222` already uses), or one
asset named `any`. The manifest is identical across a version's assets; only `service/node_modules`
differs. The daemon picks the asset matching its own platform, else `any`, else refuses with *"no
build of <name> <version> for <platform>"*.

### 1.2 Manifest

`packages/protocol/src/plugins.ts` stays the source of truth; Rust is regenerated. Changes to
`PluginManifest`:

```ts
id: PluginId            // plan 1: /^[a-z0-9][a-z0-9-]{0,63}(\.[a-z0-9][a-z0-9-]{0,63})?$/
                        // plan 3: the namespace becomes required — publisher.name (§1.3)
version: /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/  // semver, no build metadata
engines: { cadre: string }     // semver range, e.g. ">=0.2.0"; required
icon?: { glyph, tone }         // plan 2 amendment: a *declared glyph*, not a file name -- see below
permissions, settings          // unchanged; permissions are declared, shown, and NOT enforced this release
contributions:
  editor | widget: { kind, id, title, entry: "frame/<file>.html" }
  theme:           unchanged
  service:         { kind, id, name, scope, runtime?: "node" | "daemon",   // absent = node
                     entry?: "service/<file>.mjs",          // required when runtime is node;
                                                            // a daemon router may also name one
                                                            // (Asset Studio supervises a Node child)
                     methods?: [{ name, access: "read" | "write", secrets?: boolean }] }
                                                            // required when runtime is node
```

Every contribution also carries the `scope { min, max }` that landed on `main` with the scope
model (#640) while this design was in progress; the package format adopts it unchanged. The
`runtime` vocabulary is likewise `main`'s — `node | daemon`, optional, absent meaning `node` —
rather than the `native` this design first used; the two words meant the same thing.

`entry` is constrained to a `frame/` or `service/` prefix with a single file name
(`/^frame\/[A-Za-z0-9._-]+\.html$/`, `/^service\/[A-Za-z0-9._-]+\.mjs$/`). The existing
`PluginEntry` comment — that the host never turns `entry` into a URL — remains true: entries name
files the daemon reads from the package directory and streams over the protocol (§3.2); no URL is
ever formed from one.

The wire schema cannot express "a node service needs `entry` and `methods`" — `PluginContribution`
is a discriminated union whose arms must stay plain objects for the codegen — so the rule lives in
`validatePluginManifest()` beside the schema and is **enforced by the daemon's package loader**,
which reports a package that breaks it as broken.

`runtime: "daemon"` names a service whose router is compiled into the daemon (Asset Studio, Godot
Play, 3D Asset Studio's scene assets, Gear Zero Sync). The loader binds it by plugin id to a router
registered in `PluginsShared`; a package declaring `daemon` for an id this build has no router for
is refused at install with *"this build has no daemon service for <id>"*. A third party therefore
cannot claim a daemon runtime, and turning a daemon service into a `node` one later is a manifest
change plus deleting the router. A daemon router that supervises a Node child (Asset Studio) names
its `entry` too, and the daemon resolves that child from the package directory like any other.

`methods` is the whitelist the generic router enforces (§2.4); `access: "write"` methods are refused
when the resolved workspace is read-only; `secrets: true` methods receive the plugin's secret settings.

**Amended in plan 2 — `icon` is a glyph, and the icon *file* is discovered rather than declared.**
This design first had `icon` name a file at the archive root (`"icon.png" | "icon.svg"`). While plan 1
was in flight, `main` landed `PluginIcon = { glyph, tone }` — client-bundled art, chosen from a fixed
lucide set — and that is the field the manifest keeps. The **file** is not declared at all: the daemon
probes the package root and reports the name it *actually saw* as
`MachinePluginState.iconFile` (`"icon.svg"` before `"icon.png"`, absent when neither is there). The
difference is a security property, not bookkeeping: a declared file name is a string a third-party
manifest controls, and nothing that comes off a package's own manifest should decide which file the
daemon serves. See §3.4 for the precedence the client draws with.

`MachinePluginState` gains what the Store needs:

```ts
{ manifest, enabled,
  installed: { version, source: "bundled" | "registry" | "url" | "path", url?, sha256?, installedAt, platform },
  shadowed?: { version },  // a bundled copy hidden by a user-installed newer version
  iconFile?: "icon.svg" | "icon.png"   // plan 2: *discovered* at the package root, never declared
}
```

### 1.3 Ids and the one-time migration

Lands with the registry (plan 3), which is what needs namespaces; until then the built-ins keep
their flat ids and the regex admits both forms. The **seven** built-ins are then renamed
`cadre.asset-studio`, `cadre.3d-previewer`, `cadre.ui-studio`, `cadre.godot-play`,
`cadre.desktop-pet`, `cadre.zero-theme` and `cadre.gear-zero-sync` — this section said six while
Gear Zero Sync was in flight beside it, and it is a built-in like the rest, with a compiled-in
daemon router that has to move with its manifest or install-time validation refuses the package by
name. Contribution ids keep their local suffix (`cadre.asset-studio.editor`).

The daemon migrates on first read, once, the way `migrate_pixel_studio` does
(`crate::paths::migrate_plugin_ids`): the enabled set in `plugins.json`, `<state_dir>/<old>.json` →
`<state_dir>/<new>.json`, `<old>.secrets.json` likewise, and — added in the build —
`<state_dir>/<old>/`, because Gear Zero Sync keeps a directory of per-project sync state under its
id and leaving it behind would make every project re-sync from nothing. A new-name file that
already exists wins and the old one is left. **Leaving that old file standing is what makes the
migration need a marker** rather than the natural idempotence `migrate_pixel_studio` has: a flat
file still on disk is a live source, so a second run after the person cleared the new name would
put the old contents back. `<state_dir>/.plugin-ids-migrated` records that the rename has happened
and is written even when there was nothing to move.

The client's contract constants change in place. Three things the client persists are keyed by an
id and the daemon cannot reach, so they migrate on read in `plugins/builtinPluginIds.ts`: the
app-wide `installedPlugins` set (without which every plugin a person had installed stops being
offered), the `pluginWidgets` `[pluginId, contributionId]` keys, and `themeId` — a plugin theme's
client id is derived from its contribution id, so `zero-theme-zero` became
`cadre-zero-theme-zero`. The `.dsh/` project data directories are the plugin's own and keyed by
name, not id; they are untouched.

## 2. Daemon

### 2.1 Roster: two roots, one loader

`crates/cadred/src/plugins/packages.rs` (new) replaces `bundled_manifests()`:

```
bundled root:   $CADRE_PLUGIN_ROOT/<id>/            (the app's resources; absent under `cadre up`)
                or, in a checkout, plugins/<dir>/dist/  (found by the walk-up supervisor.rs:124-141 does)
installed root: <state_dir>/plugins/<id>/<version>/
index:          <state_dir>/plugins/installed.json
```

`installed.json` is `{ "plugins": { "<id>": { "version", "source", "url"?, "sha256"?, "installedAt", "platform" } } }`,
written scratch-and-rename under the existing `lock_plugin_writes` file lock. Loading reads every
`manifest.json` under both roots, validates each against the generated `PluginManifest` type, checks
`engines.cadre` against the daemon's own version with the `semver` crate, and builds the roster:
an installed id **shadows** a bundled one whatever the versions (the person chose it; the Store
shows the shadowed version and offers *"Revert to bundled"*, which is uninstall). A directory whose
manifest fails to parse, or names a file that is absent, is reported in the daemon log and in
`machine.plugins.result` as `broken: [{ directory, reason }]` rather than dropped, so a person can
see why a plugin is missing and remove it (the Store lists them under *Not loaded* with Uninstall).
The compiled constant `PLUGIN_BUNDLE_IDS` in the Tauri shell and the `include_str!` block go.

**Amended in plan 2 — `broken[].directory` is root-relative, and so is every reason beside it.**
Plan 1 sent the daemon's own absolute path (`C:\Users\<name>\.cadre\plugins\<id>\<version>`). That
field reaches **every** relay role, so a roster read handed any collaborator the machine's username
and the shape of its checkout; the duplicate-id reason carried the same thing by naming the losing
package's path. Both now carry a path **relative to the root the directory was found under** —
`<id>/<version>` under the installed root, the package's directory name under a bundled one — and the
duplicate-id reason names the other package's *id* instead of its path. Two consequences:

- The value is in `PluginPackageDirectory`'s grammar (plain `/`-joined segments, no `..`, no drive,
  no dotfile), which is exactly what `machine.plugins.uninstall { directory }` takes — so **what the
  Store lists is what it may send back**, with no path to rewrite in between.
- The daemon therefore *has no absolute path to leak*, rather than having one it remembers to gate by
  role. That is the whole point, and it holds only while nothing widens the grammar back into "any
  string that happens to be under the root".

The same rule governs every refusal these commands answer with (§2.2): the one path a refusal may
echo is the one the caller sent.

The enable bit stays in `plugins.json` as today: bundled packages are **installed and disabled** by
default (the current behaviour, where the Store's Install is the enable bit); a downloaded package is
**installed and enabled** at install time. Uninstalling a bundled plugin disables it; uninstalling a
downloaded one removes its directory and index entry and disables it.

### 2.2 Install

`PluginsService::install(source, may_write)`, spawned like `machine.node.install`:

1. **Fetch.** `registry` → `GET <registry>/registry/v1/plugins/<id>/versions/<version>` for the
   manifest and asset list, choose the platform asset, `GET` its `url` through `DaemonHttpTransport`
   (proxy and trust store apply) with `max_bytes = 256 MiB` and the 15-minute timeout;
   `url` → the same download of the URL as given; `path` → read the file. A relative or
   non-`http(s)` URL is refused (the schema's `^https?://` guard, and again by `cadred`'s own
   HTTP client, which refuses any other scheme by name before it resolves a host).

   **Amended in plan 2 — a `path` source may name an archive *or an unpacked package directory*.**
   This design said archive. A directory install is what `cadre plugin install ./plugins/x/dist`
   and the e2e fixture need, it is how a plugin author tries a build without packing it first, and
   it costs one recursive copy. A directory is **copied, never moved** — the caller's build tree is
   not the daemon's to consume — and the copy is held to the same rules an archive is: files and
   directories only (a symlink under the named directory is refused exactly as a symlink *entry* in
   an archive is, since a `path` a person pasted is no more vetted than a URL they pasted), and the
   same byte cap counted as it goes. Such an install records `source: "path"` and no `sha256`: a
   directory is not a published artefact and there is nothing for a re-download to be checked
   against.
2. **Verify.** sha256 of the bytes must equal the registry's recorded digest for `registry`
   sources; `url` and `path` sources have nothing to verify against and are recorded as such
   (`source: "url" | "path"`, the Store shows *sideloaded*).
3. **Unpack** into `<state_dir>/plugins/.staging-<pid>-<ms>/` off the executor
   (`spawn_blocking`, the `unpack_tar_gz` / `unpack_zip` pair from `node_runtime.rs`, both compiled
   on every platform now), then read and validate `manifest.json`: id and version must equal what
   was asked for (registry) or become the identity (url, path); every named entry, style, service
   entry and icon must exist; `engines.cadre` must admit this daemon; a `daemon` runtime must have a
   router. Any failure removes the staging directory and answers the reason; nothing was installed.
4. **Publish.** `rename` staging → `<id>/<version>/`, update `installed.json`, remove the previous
   version's directory if the id was already installed, settle the previous version's service
   (the existing disable path: generation bump, child killed), set enabled, bump the roster
   revision, broadcast `machine.plugins.result`.

   **A failed `installed.json` write leaves the world as it was** — either the old directory and the
   old record, or nothing at all, and never a directory the index disagrees with. A *same-version*
   reinstall is the case that needs saying so: the copy it displaces is **moved aside**, not deleted,
   and put back if the write fails. Deleting it and then removing the new directory (which is what
   plan 2 first did) left the surviving *old* record naming a directory that was gone — the roster
   reported the plugin broken from then on, and the Store could not clear it, since a `directory`
   uninstall refuses exactly the directories the index names. Of the two admissible states this
   restores rather than removes: the write that failed is the one that would have changed the record,
   so the record that survives is the old one and the only way to make the pair agree is to put its
   directory back — and removing everything would uninstall a working plugin over a failure nobody
   asked to be resolved that way. The rollback is a guard (`Publishing`), so a panic between the two
   renames is covered too, and the index write is a parameter (`InstallDeps::write_index`) so a test
   can have one refuse — with **unchanged-on-error** as that type's standing requirement, since the
   restore assumes the surviving record is the old one (`update_installed_plugins` qualifies: scratch
   file, one atomic `rename`, nothing else touched by a failure).

   The guard's own steps are best-effort — it runs because the disk already refused something — so
   each failure is **logged rather than swallowed**: a restore that did not happen leaves the one
   state this exists to prevent, and an aside copy that could not be cleaned up leaks a directory the
   roster deliberately cannot see. Reported, not swept: a sweeper would have to tell a stale aside
   from one a concurrent install is holding, and getting that wrong deletes a live package. The
   refusal the caller reads says the install "was rolled back" rather than promising an outcome the
   guard cannot guarantee.

Concurrent installs of the same id coalesce onto one; different ids proceed independently.
`may_write` is unconditional on the local socket and `owner`-only over relay, the rule
`RelayPluginsHost` already applies to `setEnabled` and `machine.node.install`.

### 2.3 Commands

Zod, all carrying `machineId` and `requestId`, dispatched beside the `machine.plugins.*` arms in
`SessionHost` and `RelayPluginsHost`, routed by `machineId` in `MultiMachineTransport`, and
excluded from fan-out broadcast for the same reason `machine.node.install` is:

- `machine.plugins.install { source: { kind: "registry", registry: url, pluginId, version }
                                    | { kind: "url", url } | { kind: "path", path } }`
- `machine.plugins.uninstall { pluginId? , directory? }` — **exactly one of the two** (plan 2).
  `pluginId` removes whatever provides that id. `directory` is the root-relative package directory
  §2.1 reports for a package the loader could not read an id out of, which is the only way the
  Store's *Not loaded* list can offer to remove one. "Exactly one" cannot be said in a schema whose
  emit is fenced, so it lives in `validateUninstall()` beside the schema (the `validatePluginManifest`
  pattern) and is **enforced by the daemon**; a client may apply it first. A `directory` the index
  still names is *refused*, naming the id to uninstall instead — taking it would leave a record
  pointing at nothing, which the roster then reports as broken forever, and the id is the index key
  so the advice holds even when the package's own manifest is unparsable.
- `machine.plugins.asset.read { pluginId, path }` — streams a package file as `binary.frame`
  chunks with the existing `BinaryFrameHeader` (`type: "plugin.asset.chunk"`, `requestId`,
  `machineId`, `seq`, `final`, `contentType`) through `ReplyContext::reply_binary`, 256 KiB per
  chunk, the shape `fs.readFile.chunk` uses; an empty file is one `seq 0 / final true` frame, since
  this command has no terminal text event. `path` must be one the manifest names (an editor or
  widget entry, or the icon); anything else is refused — a package directory is not a file server.
  The resolved file must also lie inside the package directory after symlinks are followed.
  Cap 64 MiB. Any share role may read; a frame document and an icon are what the Store shows.
- `machine.plugins.result` grows `installing: string[]` (ids with an install in flight) and
  `broken: [{ directory, reason }]` (§2.1). `installing` carries only the ids that are **known**: a
  registry install names its id up front, but a URL or a path install has no id until its archive is
  unpacked and its manifest read, so it is absent from the list while it downloads. That is the
  honest answer rather than a placeholder — a client showing progress for a URL it pasted knows that
  from its own pending request.
- `machine.plugins.result` also grows `installed?: { pluginId, version, replaced? }` — the package an
  install put there, on the **correlated reply to that install and nowhere else**. Optional because a
  read, a set-enabled, an uninstall and the uncorrelated post-write broadcast all answer with this
  same message type and installed nothing, so absent means "not an install's answer". Both clients
  first reconstructed this by difference — the Store diffed the ids it held, `cadre plugin install`
  read the roster twice and compared `(version, installedAt, source)` — and both were wrong for a
  reinstall of a version already recorded, which moves no id and, on a coarse clock, no stamp. The
  daemon already computes it (`InstallOutcome`); the reply carries it.
- Refusals travel on the out-of-band error channel every `machine.*` command already uses — the
  `session.event { kind: "error" }` on the `vcs` pseudo-session, correlated by `requestId` — not a
  new event type.

### 2.4 Generic Node service router

`crates/cadred/src/plugins/node_service.rs` (new) is `ui_studio.rs` with the per-plugin constants
read from the manifest: `Router { plugin_id, contribution_id, entry, methods }` over the unchanged
`Supervisor` / `NodeLauncher` / `StudioAuthorizer`. `dispatch`:

1. method not in `methods` → `UNKNOWN_METHOD`;
2. `access_of(method)` → `resolve_context(call.context, requester, access)` → `Workspace { root, can_write }`;
3. body `{ config, params }` with `config` from `read_plugin_config`; `secret` set to the JSON of
   the plugin's secrets map when the method declares `secrets: true`, else absent;
4. `supervisor.call(...)` exactly as `ui_studio.rs:194-208`.

`NodeLauncher` resolves the entry from the package directory the roster recorded, not from
`CADRE_PLUGIN_ROOT/<id>/service.mjs`; the walk-up in `supervisor.rs:124-141` is deleted with it.
The child's cwd is the package's `service/` directory so bare imports resolve against its
`node_modules`.

**UI Studio is converted to this router** and `ui_studio.rs` is deleted; its 27 methods and 11
write methods move into `plugins/ui-studio/manifest.json`. That conversion is the test that the
generic router is generic. Asset Studio and Godot Play stay `daemon` — Asset Studio's download-token
and binary-chunk machinery is its own, and generalising it is the later work that lets it leave the
bundle.

The framing helper both services hand-roll (`writeFrame`, the 8-byte header, the two byte limits)
moves to `plugins/frame-runtime/service.mjs` as `serve(handlers)`; both services import it. It is
the JS half of `cadre-plugin-ipc` and is versioned with it.

### 2.5 Tauri shell

`resolve_plugin_bundle` keeps handing `CADRE_PLUGIN_ROOT` to the daemon; the directory now holds
**every** bundled package (`plugin-bundles/<id>/` with `manifest.json`, `frame/`, `icon`, and
`service/` where there is one), declared once in `tauri.conf.json` as the directory rather than two
named entries. One new app command, `pick_plugin_archive`, opens the native file dialog filtered to
`.tgz`/`.zip` and returns the chosen **path** — it reads nothing, on the pattern of
`save_recovery_kit`; the daemon reads the file. No `dialog:` permission is granted to the page.

## 3. Client

### 3.1 Roster

`pluginRegistry.ts` mirrors the new `MachinePluginState`. `pluginBundles.ts` is deleted; its
sandbox-token function moves to `pluginFrames.ts` unchanged in meaning: `main` already decides it
from the manifest's `permissions` (`allow-scripts`, plus `allow-downloads` when the plugin declares
the `downloads` permission), never from the plugin id. `pluginRestore.ts`'s `bundled` fact — "this
build ships a document for the contribution" — becomes "the machine's roster names an entry for
it", which is what an installed package makes true.

### 3.2 Frame code from the daemon

`pluginAssetOrigin.ts` becomes `pluginAssets.ts`: `readPluginAsset(machineId, pluginId, path)`
issues `machine.plugins.asset.read`, reassembles the chunks, and caches by
`(machineId, pluginId, version, path)` for the life of the page. Frames are fetched on first open,
not at boot; the icon is fetched when a card or tile renders and handed to `<img>` as a blob URL,
which the CSP's `img-src blob:` already allows. The web build's `blocked` gate in
`pluginAssetOrigin.ts:65-68` goes with the file — its reason ("no daemon route for plugins") no
longer holds — but the web build is not a target of this work and is not tested beyond unit level.

### 3.3 The frame loader, and the one CSP change

A `srcdoc` frame inherits the app's CSP, whose `script-src` admits `'self'`, `'wasm-unsafe-eval'`
and the sha256 of every inline script `plugin-frame-csp.mjs` found in `dist-plugin/` at build time.
A frame installed at runtime has no hash in that list, so its inline module cannot run; and
`'unsafe-inline'` would not help, because a policy that carries hashes ignores it.

The app therefore ships **one** frame document, `plugin-frame-loader.html`, built and hashed with the
app exactly as the six frames are today. It contains one inline module that waits for a
`cadre-plugin-bridge.document { html }` message from `window.parent` (the same
`event.source === window.parent` filter the frame runtime uses), refuses a document with any
`<script src>` (the same `isSelfContainedPluginDocument` rule the boot fetch applies today), sets it
as its own document (`document.documentElement.innerHTML = html` — inline styles apply,
`style-src` already allows `'unsafe-inline'`, and scripts inserted this way do not run), then
executes every `<script type="module">` **in document order**, each with

```js
await import(URL.createObjectURL(new Blob([script.textContent], { type: "text/javascript" })));
```

which requires exactly one addition to `script-src`: **`blob:`**. That is the widening, and it is
small: a `blob:` script URL can only be minted by script already running in the page, so it grants
nothing to an attacker who cannot already execute script, which is the case the hash list exists
for. `data:` is not added (a `data:` script needs no prior execution). `worker-src` and
`child-src` already carry `blob:`. `plugin-frame-csp.mjs` shrinks to hashing the loader.
Sequential, awaited imports keep the order the three built-ins with upstream side-effect scripts
depend on (`vite.plugin.config.ts`'s header: the loader module first, the upstream client after).

The package's frame artifact is therefore exactly the single-file HTML `vite.plugin.config.ts` builds
today; only its output location changes (§5). Whether a sandboxed opaque-origin frame can `import()`
its own `blob:` URL under WebKit as well as Chromium is the first thing plan 1 proves, with a
Playwright spec run under both engines, before anything is built on it.

The handshake order is: iframe `load` → host posts `document` → loader executes it (the plugin's
entry calls `connect()` at top level, so its `message` listener exists when the last `import()`
resolves) → loader posts `cadre-plugin-bridge.loaded` to its parent → host posts `init` with the
port, exactly as today. The frame runtime's `connect` is unchanged; the plugin's code sees the
same `init` it does now. The loader refuses a document above 32 MiB, refuses a second `document`
message, and a second `load` on the iframe still revokes the bridge (`pluginBridge.ts:940-958`).
The host waits at most 10 s for `loaded` before marking the frame `blocked` with the reason.

### 3.4 Bridge methods without host code

`pluginBridge.ts:614` currently refuses any method no client TypeScript registered. New rule: when
no registration exists and the plugin's manifest declares a service, the call is forwarded as a
`plugin.call` through `hostRuntime.call` with the bridge-validated identity, params as given, and
the answer returned as the result — what `assetStudioBridge`'s plain forwards do by hand. Methods
the manifest does not list are refused by the daemon's whitelist, not the client. The 64 KiB
envelope ceiling applies; binary transfer for third-party services (the `upload`/`download` pair
`hostRuntime.ts` types for Asset Studio) stays Asset Studio's until the daemon router leaves the
bundle. The five built-in bridges remain, re-keyed to the new ids.

**Icons: three steps, in this order** (plan 2 amendment; this is the rule §3.5's "Icons" sentence
now defers to). `pluginIcon.tsx` draws, for one roster entry:

1. the manifest's **declared glyph** (`icon: { glyph, tone }`, §1.2) — client-bundled art, so it
   costs no round trip and is what all six built-ins use;
2. else the package's **icon file**, when `MachinePluginState.iconFile` says the daemon saw one, read
   through `machine.plugins.asset.read` and handed to `<img>` as a blob URL (`img-src blob:` is
   already in the CSP);
3. else the **first contribution's kind** (`editor` → `LayoutPanelLeft`, …).

The per-id glyph *table* is what goes; the kind fallback stays. A read that is in flight and a read
that failed both draw the glyph, so anything waiting for a roster's artwork to stop changing (the
screenshot capture) needs "the read settled" as a separate fact from "there is a URL" — otherwise it
waits out its deadline on a package whose icon is never coming. An installed package that ships no
`icon.*` and declares no glyph lands on step 3, which is a fine outcome and needs no install-time
refusal.

### 3.5 Plugin Store

`PluginStorePage.tsx` keeps its layout and grows a source. Two lists: **Installed** (the roster:
bundled and downloaded, enabled and not, with version, publisher, *bundled* / *sideloaded* badges,
Enable / Disable / Uninstall / *Revert to bundled*, and **Update** when the catalog has a newer
compatible version) and **Catalog** (`GET <registry>/registry/v1/plugins?q=` from the page — the
desktop app has network — showing name, publisher, description, icon from
`/registry/v1/plugins/<id>/icon`, latest compatible version, and **Install**). Two buttons beside
the search box: *Add from file…* (`pick_plugin_archive` → `path` source, offered only when the target
machine is the local one **and** the page is running in Tauri — a browser tab has no native dialog
and nothing honest to put in the field instead) and *Add from URL…* (an inline URL prompt, validated
before it is sent, → `url` source). A plugin the roster reports in `installing` shows a spinner with
its own actions disabled. Every refusal — including the daemon's "uninstall `<id>` instead" — is
shown rather than swallowed. (The verbs were *Install from …* in this design; see the naming
amendment below.)

**Amended in plan 2 — the package verbs are named apart from the app-layer ones.** While plan 1 was
in flight, `main` landed the app-wide installed layer (#645): in this Store, **Install** and
**Uninstall** already mean *"record this plugin in `installedPlugins` so its contributions are
offered"* — an app-wide bit, nothing to do with files on a machine. A contribution is offerable iff
the plugin is installed app-wide **and** enabled on the machine, and the daemon's install sets only
the second. So:

- the package verbs are **Add from file…** / **Add from URL…** (not "Install…"), **Delete package**
  on a card, **Delete** on a *Not loaded* row, and **Revert to bundled** where a bundled twin is
  shadowed. Upstream's Install / Uninstall and the per-machine switch stay exactly as they are,
  beside them.
- every i18n key follows the split (`workspace.pluginStore.package*`); the `…install*` keys are
  upstream's and are never reused for one of these. Two orthogonal questions sharing one word would
  teach a reader that one control undoes the other.
- a successful add **also** records the app layer (`setPluginInstalled(id, true)`), or the package is
  on the machine and offered nowhere. It records the id the daemon named (`installed.pluginId`,
  §2.3) and it records it **whatever the prior state was**. Plan 2 first did this by difference and
  deliberately skipped an id that was already present; that was wrong in one sharp case, and this is
  the amendment. Sideloading a newer version of a *bundled* plugin the person had uninstalled
  app-wide produced no visible change at all — the id was in the roster all along as the bundled
  copy, so no difference named it, and the package landed, the machine bit was set, the newer
  version shadowed the bundled one, and nothing offered it. A record made by difference is an
  inference; clicking **Add from file…** or **Add from URL…** is an explicit request for that
  package to be usable, so it is not one.

**And the confirmation names the source, not the plugin.** This design said the dialog shows name,
publisher, version and the declared permission list. It cannot: the manifest is inside an archive
**the daemon opens and the page never does** (§2.2, §2.5), so before an install there is no name, no
version and no permission list to show — and a name taken from a file name is exactly the string an
attacker controls. What the dialog shows instead is the two things that *are* known:

- **where the package is coming from**, in full and untruncated (a middle ellipsis is precisely where
  a lookalike hostname hides), plus the machine it is going onto by name, since "this machine" is
  ambiguous over a relay;
- **what installing one means in this release**, as the fixed sentence *"This release grants every
  permission a plugin declares; a service runs with the same access as the daemon."* — said every
  time, unconditionally, with no branch that omits it and no caller able to suppress it. It is the
  whole security disclosure at this point in the product's life.

That is still the screen the deferred permission model will later put its choices on; with a registry
(plan 3) it gains the name, version and digest the *registry* vouches for, which is metadata a server
asserted rather than an archive claimed.

Update check: when the Store opens (and at most once a day while it stays open) the page fetches
the catalog entry of every installed `registry`-sourced plugin, compares versions with `semver`,
filters by `engines.cadre` against the machine's `daemonVersion`, and marks updates; the workspace
nav's Plugins entry shows a count badge. Nothing installs on its own.

Icons: **superseded by §3.4's three-step precedence** (plan 2). The sentence here used to say the
per-id glyph table is deleted and each built-in ships its glyph as `icon.svg`; what is true is that
the *table* is deleted, the glyph is a declared manifest field, and a package's `icon.*` file is the
second step rather than the only one. The catalog's icons still come from the registry and an
installed plugin's from the daemon.

Settings › Connection gains **Registry URL** with the official default (`DEFAULT_REGISTRY_URL` in
`@cadre/protocol`; the dev stack's is `http://localhost:8792`), stored in the `~/.cadre/gui`
config document like the other GUI settings. One registry at a time.

## 4. Registry service

### 4.1 Shape

`services/api/cmd/cadre-registry`, a third binary in the existing Go module — a separate container
and deployment, but the same module, because `internal/auth`, `internal/db`, `internal/ratelimit`
and the S3 seam are `internal/` and a module of its own could not import them (the reason
`cmd/cadre-relay/main.go:25-28` records for the relay). It listens on `:8792`, owns Postgres schema
`registry` (`CADRE_REGISTRY_DB_SCHEMA`, no default, `schema.Validate`d), migrates it from its own
embedded set `migrations/registry/*.sql` through a `db.MigrateFS` that takes the `fs.FS`
(`db.Migrate` keeps its meaning for `cadre-api`), verifies `cadre-api` tokens with
`auth.NewRemoteKeySet` + `NewVerifier` + the lifecycle floor read from the `api` schema exactly as
the relay does, and rate-limits with `ratelimit.New`. Health at `/health` reports the database and
the object store. Caddy: `@registry path /registry/v1 /registry/v1/*` → `cadre-registry:8792`;
`NO_PROXY` lists gain the name; compose gains the service (depends on postgres, cadre-api, minio,
all `service_healthy`); `deploy/cadre-registry.Dockerfile` is the relay's with the binary name
changed; `services-image.yml` gains a fourth build step and a health probe.

Archives live in the S3 bucket `S3_REGISTRY_BUCKET` (dev: `cadre-plugins`, provisioned by the
same MinIO entrypoint that creates `cadre-archives`) under
`plugins/<id>/<version>/<platform>.tgz` and `plugins/<id>/<version>/icon.<ext>`. The registry
**writes** objects — unlike the relay it must read the archive to validate it — by presigning a PUT
with the relay's signer (`relay.NewS3ArchiveStorage`, whose `PresignPut`/`PresignGet`/`DeleteObject`
are exported) and sending the bytes itself, the presign-and-send `DeleteObject` already does.
Downloads are a `302` to a presigned GET.

### 4.2 Tables

```sql
registry.publisher      (name text pk, owner_user_id text not null, created_at)
registry.plugin         (id text pk, publisher_name fk, display_name, description, created_at, unpublished_at)
registry.plugin_version (plugin_id fk, version text, manifest jsonb, engines_cadre text,
                         published_by text, published_at, yanked_at, pk (plugin_id, version))
registry.plugin_asset   (plugin_id, version, platform text, object_key text, sha256 text, size_bytes bigint,
                         pk (plugin_id, version, platform), fk (plugin_id, version))
```

`publisher.name` is the id prefix; one account may own several. Admin is `public."User"."isAdmin"`,
read by the registry the way the relay reads `api` tables — the first Go route to consult that
column.

### 4.3 Routes

| route | auth | does |
|---|---|---|
| `GET /registry/v1/plugins?q=&cursor=&limit=` | none | search name/description; latest non-yanked version per plugin; unpublished plugins absent |
| `GET /registry/v1/plugins/{id}` | none | plugin, publisher, every non-yanked version |
| `GET /registry/v1/plugins/{id}/versions/{version}` | none | manifest, `assets: [{platform, sha256, sizeBytes, url}]` where `url` is the download route |
| `GET /registry/v1/plugins/{id}/versions/{version}/download?platform=` | none | `302` to a presigned GET; `platform` defaults to `any` |
| `GET /registry/v1/plugins/{id}/icon` | none | `302` to the latest version's icon, `404` when none |
| `POST /registry/v1/publishers {name}` | user | claim a publisher name; `409` when taken |
| `GET /registry/v1/publishers/mine` | user | the caller's names |
| `PUT /registry/v1/plugins/{id}/versions/{version}?platform=` | user, owner of the id's publisher | body is the archive (`application/gzip` or `application/zip`, ≤ 256 MiB); validate; store |
| `DELETE /registry/v1/plugins/{id}/versions/{version}` | owner or admin | yank: hidden from new installs, existing installs untouched |
| `DELETE /registry/v1/plugins/{id}` | owner or admin | unpublish: every version yanked, plugin hidden |

Publish validation: the archive unpacks in memory with `archive/tar`+`compress/gzip` or
`archive/zip` (both refuse `..`, absolute paths and symlinks); `manifest.json` validates against the
`PluginManifest` definition of the emitted `protocol.schema.json` with `santhosh-tekuri/jsonschema/v6`
(the library `packages/protocol/go` already proves the artifact with), from a copy embedded in the
service and held equal to the artifact by a freshness test; `manifest.id` must equal `{id}`,
`manifest.version` must equal `{version}`, the id's publisher must be the caller's; every entry,
style, service entry and icon named must exist in the archive; a version that already has an asset
for that platform is `409` (versions are immutable — publish a new one). The icon is extracted and
stored beside the archive. A refused publish stores nothing.

Refusals are byte-identical across "no such plugin" and "not yours", the discipline
`internal/server/org_test.go:26-45` explains.

### 4.4 CLI

`cadre plugin` gains four verbs in `crates/cadre-cli/src/verbs/plugin_verb.rs`:

- `pack <dir> [--out <file>]` — validates `<dir>/manifest.json` (id, version, every named file
  present) and writes `<id>-<version>[-<platform>].tgz`; prints the sha256. `<dir>` is a **built**
  package directory; building it is the plugin's own build (§5).
- `publish <archive> [--platform <os-cpu>|any] [--registry <url>]` — resolves the account with
  `resolve_account`, mints a bearer with `RelayRest::authenticate` (the registry accepts the relay
  audience), `PUT`s the archive through `DaemonHttpTransport`, prints the version's download URL
  and sha256. Not run against any public registry in this release; the dev stack is the target.
- `install <archive|url|publisher.name[@version]> [--machine <id>]` — sends
  `machine.plugins.install` to the local daemon (or over relay when `--machine` names a remote
  one); prints the roster line.
- `list [--machine <id>]` — the roster: id, version, source, enabled.

`argv.rs`'s allowlist in the Tauri shell is untouched; none of these verbs is launched by the app.

## 5. Build

`plugins/<dir>/` keeps its sources. A plugin's `pnpm build` produces `plugins/<dir>/dist/` in the
package layout: `manifest.json` copied, `icon.*` copied, `frame/<contribution>.js` (+ `.css`) from
the library-mode vite build, and for a `node` or `daemon` service with a Node entry, `service/`
with the entry files and a hoisted `--prod` `node_modules` for the **host** platform (the pnpm
`supportedArchitectures` install `pack-sidecar.mjs:251-262` does today, moved into
`scripts/build-plugin-package.mjs` and parameterised by `--target`). `build-plugin-frames.mjs` and
the `SERVICE_PLUGINS` table in `pack-sidecar.mjs` are replaced by one loop over `plugins/*/dist`
that copies each into `src-tauri/plugin-bundles/<id>/`. `plugin-frames.json` goes; the plugin list
is the directory. The dev daemon reads `plugins/*/dist/manifest.json`, so a plugin edited in a
checkout must be rebuilt to be seen — the same rule `vite.config.ts:76-79` states for frames today.

## 6. Testing

Every new behaviour has a test that fails without it.

**Rust** (`crates/cadred`): roster from two roots with shadowing and a broken manifest reported;
`engines.cadre` refusal; install from a path fixture (`.tgz` and `.zip`, on every platform),
staging removed on each failure class (bad digest, missing entry, foreign id, daemon without
router), atomic publish and previous-version removal; uninstall of bundled (disable only) and
downloaded (removed); id migration of enabled set, config and secrets; `asset.read` chunking and
refusal of unnamed paths; generic router over a fake service (whitelist, write refusal, secrets
attached only when declared, cwd); relay host: install/uninstall owner-only, asset read any role;
coalesced concurrent installs. `cadre-cli`: `pack` output and refusals; `publish` against a fake
HTTP transport.

**Go** (`services/api`): route matrix (each route × anonymous / user / owner / admin / machine
token); publish validation for each refusal, with the stored-nothing assertion; yank and unpublish
visibility; download redirect; byte-identical refusals; the S3 round trip through the real MinIO
(`TestPublishedArchiveRoundTripsThroughRealObjectStorage`, the pattern of the relay's presign test);
schema freshness against the protocol artifact; `MigrateFS` creates nothing outside `registry`.

**TypeScript**: protocol schema tests for every new shape and the id regex; `pluginAssets` chunk
reassembly and cache key; the bridge's generic forward (registered method wins, unregistered
forwards, no-service refuses); Store states (installed / catalog / update badge / sideloaded /
confirmation content); update check filtering by `engines.cadre`; Settings registry URL.

**e2e**: the Store installs a fixture package from a path through the real daemon and its editor
opens and renders — the one test that proves the loader's `blob:` import works in a real webview;
the catalog renders against a stub registry route; uninstall removes the sidebar entry. Per the
repo rule these are small serial spec files.

## 7. Delivery

Three plans, three PRs, opened after the review loop and **held unmerged** at the user's request:

1. **Packages and the loader** — §1, §2.1, §2.3 (`asset.read` only), §2.4, §2.5, §3.1–3.4, §5,
   the id migration, built-ins converted, UI Studio on the generic router. The app behaves as
   before from the outside; the roster now comes from directories.
2. **Install paths and the Store** — §2.2, the rest of §2.3, §3.5 without the catalog,
   `cadre plugin pack|install|list`, `pick_plugin_archive`.
3. **Registry** — §4, catalog and updates in the Store, `cadre plugin publish`, deploy and CI.

Each is reviewed before its PR opens (own pass, then Codex via the piped-diff route, then triage),
and the PR description says which route was used.

## Deferred, on purpose

- **Permission enforcement** — Node's `--permission` flags per manifest entry, network disclosure,
  and the install-screen choices. The screen and the manifest field exist; nothing enforces.
- **Binary transfer for third-party services** — the generic bridge forwards JSON only.
- **Asset Studio and Godot Play as `node` services** — their daemon routers stay until the
  download-token machinery is generalised.
- **Signed registry metadata** — trust in the index rests on TLS to the official host.
- **Chunked upload of a local archive to a remote machine** — a path source names a file on the
  target machine; remote machines install from the registry or a URL.
- **Publishing the frame SDK to npm, `cadre plugin init`, a public registry deployment.**

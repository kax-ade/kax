# Plugin scope model: bind, open, persist

**Date:** 2026-09-07
**Components:** `protocol`, `cadred`, `desktop`
**Status:** approved
**Supersedes:** the session-or-project XOR introduced by #619; extends
[plugins on remote machines](./2026-09-04-plugins-on-remote-machines-design.md).

## Problem

A plugin instance today is bound by `PluginScope { sessionId?, workspacePath?, contextId? }`
(`packages/client/src/workbench/pluginContext.ts`): *either* session-bound *or* project-bound,
inferred from which optional field is present. The consequences, in the order the user ranked them:

1. **Nothing about an open plugin tab survives a restart.** `pluginPane.ts` registers no editor
   serializer, by design, because a cold-restored tab "opened as an empty pane until the roster and
   the frame document arrived". Every other pane (`shellPane.tsx`, `previewPane.tsx`,
   `markdownPane.tsx`, `mcpPane.tsx`) restores.
2. **The XOR is re-derived in five places** — `validPluginScope`, `hostInstall.ts`'s
   `pluginWorkspace`/`pluginTargetWritable`, `plugins/frame-runtime/index.ts`'s `connect`,
   `asset_studio/authz.rs::resolve_context`, and the pair `pluginProjectAvailable` /
   `pluginHeaderActions` — and there are **two open paths** that must agree by hand
   (`SessionHeader` → session scope; `PluginSidebar`/`openProjectPlugin` → project scope; both again
   inside `PluginStorePage` as `openPlugin`/`openStandalone`). Generic host code special-cases plugin
   ids: `godot-play`'s retained container, `asset-studio`'s `allow-downloads`, the `aseprite`
   rewrite/maximize/dialog, `PluginStorePage`'s `!== "godot-play"`, and `pluginIcon.tsx`'s tables.
3. **Two binding kinds cannot exist.** The theme and the desktop pet are app-level in every way
   that matters but are enabled *per machine* (`~/.cadre/plugins.json`), so they go dark in browser
   mode and whenever the local daemon is down; and nothing can be machine-level without a project
   (a Node-runtime panel, a Godot launcher that picks any project on the machine).

## Decisions

Recorded before the design because each one was a choice with a rejected alternative.

- **D1 — Binding is a chain of anchors, `app < machine < project < session`.** Each link implies the
  ones above it: a session has a working directory on a machine; a project is a directory on a
  machine. The anchor set of an instance is therefore always one of `{}`, `{machine}`,
  `{machine, project}`, `{machine, project, session}`. *Rejected:* a discriminated union of scope
  kinds (Asset Studio would need two identical editor entries and "project plus optional session"
  has no home); a free set of anchors (a diff tool over two projects becomes an app-level plugin that
  opens two project handles internally — the right call for now).
- **D2 — A contribution declares `scope: { min, max }`.** Filtering, resolution, authorization and
  persistence are all derived from the declaration; no plugin id appears in generic host code.
- **D3 — Restore durability follows the anchor.** An `app` tab is live immediately; `machine` and
  `project` tabs wait indefinitely for their machine and never self-close; a `session` tab waits
  while its machine is unknown or offline and becomes *gone* only when the machine is back and no
  longer has the session. Nothing is dropped silently: a tab that cannot load shows *why*, and the
  only terminal state is visible and offers a way out.
- **D4 — One resolver behind every entry point; entry points filter by level.** In-context menus
  (session header, project sidebar, machine settings, app menu) offer only what the level they stand
  at can satisfy, so they never prompt. The Plugin Store and a future command palette pass whatever
  the route knows and let the resolver prompt for the missing links.
- **D5 — Enablement has two layers.** An app-wide *installed* set in the GUI's own config document
  (`~/.cadre/gui` via `ConfigStore`; `localStorage` in the web build — the same place `themeId` and
  `dockLayout` live, per the config-storage policy) and, for anything machine-bound, the per-machine
  *enabled* set the daemon already holds and enforces. A machine contribution is offerable only when
  both hold; an `app` contribution has only the first layer. *Rejected:* keeping everything
  per-machine (the theme and pet stay tied to a daemon); enablement-follows-home with one toggle
  (the user wants an app-wide off switch for machine plugins too).
- **D6 — `desktop-pet` is an `app`-level observer**, not session-bound. It follows the active
  session through the host API, which is what it already does; one frame, no reload on chat switch.
- **D7 — Pixel Studio (`aseprite`) is deleted**, not migrated. It has no manifest, is absent from
  `bundled_manifests()`, and survives only behind `import.meta.env.DEV`.

## Design

### 1. Vocabulary (`@cadre/protocol`, regenerated into Rust and Go)

```ts
export const PluginScopeLevel = z.enum(["app", "machine", "project", "session"]);
export const PluginScope = z.object({ min: PluginScopeLevel, max: PluginScopeLevel }); // min ≤ max
```

The anchors themselves are a plain interface, not a schema — they never travel as a unit:

```ts
/** The anchors one instance holds. `sessionId` and `workspacePath` each require `machineId` (D1). */
interface PluginAnchors { machineId?: string; workspacePath?: string; sessionId?: string }
```

The level is read off the deepest link present: `sessionId` → `session`, else `workspacePath` →
`project`, else `machineId` → `machine`, else `app`. A `session` instance *carries* its
`workspacePath` (the resolver fills it from the session's cwd, so a `project..session` frame knows
its directory), but the rule does not *require* it: the daemon takes a session's directory from the
session itself, and an older client that sends `{machineId, sessionId}` alone is still a valid
`session` call.

Two pure functions in a **zod-free module**, `packages/protocol/src/plugin-anchors.ts`, exported
from the barrel *and* as the subpath `@cadre/protocol/plugin-anchors` (a second `tsup` entry) so
`plugins/frame-runtime` can import them without pulling zod into every frame document:

- `pluginLevelOf(anchors): PluginScopeLevel | undefined` — `undefined` for a broken chain
  (`sessionId` or `workspacePath` without `machineId`, or an empty string in any link).
- `truncatePluginAnchors(anchors, level): PluginAnchors` — drop the links below `level`.

These replace every hand-written XOR. `PluginContextRef` on `plugin.call`/`plugin.result`/
`plugin.error` keeps its shape and its **required** `machineId` — a call always targets a machine
(an `app` contribution has no service), and the transport routes by it — so both existing wire
forms stay valid and the Rust consumers keep a non-optional `machine_id`. What changes is the rule
its doc comment states: `sessionId` and `workspacePath` are no longer exclusive. `contextId` (which
connection reaches the machine) is *not* on the wire; it stays client-side and joins the persisted
ref because restore needs it to find the machine row.

Every editor, widget and service contribution gains a required `scope`. A theme has no `scope`
field: it is data the client applies, `app`-level by definition. Bundled values:

| plugin | contributions | `scope` |
|---|---|---|
| `zero-theme` | theme | — (`app` by kind) |
| `desktop-pet` | widget | `app..app` (D6) |
| `3d-previewer` | editor | `project..project` |
| `asset-studio` | editor, service | `project..session` |
| `ui-studio` | editor, service | `project..session` |
| `godot-play` | editor, service | `project..session` |

### 2. Manifest: declare, don't special-case

Every per-id branch in the host becomes a declared field, validated by the schema:

| today | declaration |
|---|---|
| `godot-play` retained DOM container (`pluginPane.ts:563-589`) | editor `frame: "iframe" \| "native"` (default `iframe`); native frames get the retained-container lifecycle |
| `allow-downloads` for `asset-studio` (`pluginBundles.ts:86-91`) | `permissions` gains `"downloads"`; the iframe `sandbox` attribute is computed from the plugin's permissions — the first consumer `permissions` has had |
| `PluginStorePage.tsx:608` `!== "godot-play"` ("Godot Play runs in Rust") | service `runtime: "node" \| "daemon"` (default `node`); the Store's "needs Node" hint reads it |
| `pluginIcon.tsx` per-id icon and gradient tables | manifest `icon: { name, tone }` where `name` is a key into the bundled glyph set and `tone` a named gradient — a *name*, never a URL, for the same reason `entry` is never read (PR 3) |
| `aseprite` rewrite, maximize, dialog string | deleted (D7) |

`entry` stays as it is — declared, never read; the frame bundle table remains the build's own.
`permissions` stays a closed enum.

**The client bundles the manifests it ships frames for.** `pluginBundles.ts` imports each bundled
plugin's `manifest.json` beside its frame URL. That is what gives an `app`-level plugin a manifest
with no daemon in reach (browser mode, local daemon down), and it is also the compatibility answer
for a roster from a daemon whose manifests predate `scope`: the client completes the roster entry
from its own copy of the same file, keyed by plugin id — no hand-written table.

### 3. Availability: one function, one reason vocabulary

```ts
type PluginUnavailableReason =
  | "not-installed"        // D5 layer 1
  | "disabled-on-machine"  // D5 layer 2
  | "machine-unknown"      // no roster has arrived yet (pending, not denied)
  | "machine-offline"
  | "level-out-of-range"   // pluginLevelOf(anchors) < min
  | "no-frame-bundle"      // this build ships no document for the contribution
  | "daemon-too-old";      // the daemon does not advertise the level

function contributionAvailability(
  contribution, anchors, snapshot,
): { state: "offerable" } | { state: "unavailable"; reason: PluginUnavailableReason };
```

`snapshot` is a `Pick` of the store: `installedPlugins`, `machines` (online, plugins roster,
`supportedLevels`), `active.contextId`. The function replaces `pluginProjectAvailable`,
`pluginHeaderActions`' filter, `pluginContributionStatus`'s tri-state (which becomes a thin wrapper
for the workbench code that may not import the store) and `PluginStorePage`'s inline checks. The
same reason enum drives the restore placeholder (§6) — "why can't I open it" and "why is this tab
still loading" are one vocabulary and one set of i18n strings.

**Installed set.** `Settings.installedPlugins: string[]`, alongside `themeId` in
`currentSettings`. Default when the key is **absent** (an existing install): seeded once from the
first `machine.plugins.result` to arrive, from its `enabled` ids, then written — so an existing
user's plugins stay where they were. Once the key exists (even as `[]`) no seeding happens. A fresh
install has `[]`.

**Plugin Store.** Every plugin shows an *Install / Uninstall* control for the app layer. A plugin
with any `machine`-or-higher contribution additionally shows, once installed, an *Enabled on
‹machine›* switch for the Store's current machine, writable under the caller's share role as today.
An `app`-only plugin has no machine row. The existing `install`/`uninstall` strings move to the app
layer; the machine switch gets `enable`/`disable` strings.

### 4. Resolver and entry points

```ts
openPlugin(
  ref: { pluginId, contributionId },
  known: PluginAnchors,               // what the entry point stands on
  opts?: { contextId?: string; title?: string },
): Promise<"opened" | "cancelled" | { refused: PluginUnavailableReason }>
```

- `level = pluginLevelOf(known)`. If `level ≥ scope.min`, anchors are
  `truncatePluginAnchors(known, <the lower of level and scope.max>)` — a session header opening the
  3d-previewer yields a `project` instance. If `level < scope.min`, the resolver prompts once with a single
  generic picker for the missing links in order: machine (from the active context's rows) →
  project (from that machine's registered project paths) → chat (a live session in that project).
  `PluginSidebar`'s machine/path dialog is the seed of this picker and is generalised, not
  duplicated.
- After any `await` (the dynamic import, the picker) the resolver re-checks
  `contributionAvailability` and that the route/context has not moved — the staleness re-checks
  `openProjectPlugin` and `PluginStorePage.openPlugin` each hand-wrote, once.
- Entry points filter with `contributionAvailability` and supply what they know:

  | entry point | supplies | offers |
  |---|---|---|
  | session header Plugins menu | `{machine, project(cwd), session}` | `scope.min ≤ session` |
  | project sidebar | `{machine, project}` | `scope.min ≤ project` |
  | machine settings page | `{machine}` | `scope.min ≤ machine` |
  | app menu (Plugins ▸ …) | `{}` | `scope.min = app` |
  | Plugin Store, command palette | whatever the route knows | everything installed; prompts |

`PluginStorePage`'s `openStandalone`/`openPlugin`, `pluginProjects.ts`'s `openProjectPlugin` and
`pluginHeaderActions.ts`'s filter are deleted.

### 5. Instances and identity

One exported type replaces `PluginIdentity`, `PluginBridgeIdentity`, `BridgeIdentity`,
`PluginPaneRef` and `PluginFrameTarget`:

```ts
interface PluginInstanceRef extends PluginAnchors {
  pluginId: string;
  contributionId: string;
  contextId?: string;   // client-side; the connection the anchors were resolved through
}
```

plus `instanceId` where a live frame needs it. Tab identity (dedupe, `matches`) is
`pluginId + contributionId + anchors + contextId`. The resource URI keeps the `cadre-plugin:` scheme
with the anchors and `contextId` in the JSON query and nothing in the path but plugin and
contribution ids, so an `app` tab is `cadre-plugin:/<plugin>/<contribution>` with no query. The
frame runtime receives the anchors and exposes `level`, so a `project..session` plugin branches on
`bridge.level === "session"` to show "send to agent" instead of sniffing `sessionId`.

**Widgets.** `PluginWidgetLayer` mounts one frame per installed, shown `app`-level widget with
`anchors = {}`; the pet's `pet.state` reads the store's *active* session instead of its identity's.
`cadre.pluginWidgets` (position, hidden) moves from `localStorage` into `Settings.pluginWidgets`.

### 6. Persistence and restore

A serializer for `cadre.pluginEditor`, shaped like `shellPane.tsx:301-316`:

```ts
interface PersistedPluginEditor {
  v: 1;
  ref: PluginInstanceRef;        // anchors + contextId
  title: string;
  scopeLabel?: string;           // "machine · path" for the description line
}
```

Layout lives where every other pane's does (`dockLayout`, ConfigStore). The right-hand column the
old comment feared is the user's own saved column coming back — that is what restore means; the real
defect was the empty pane, which the placeholder fixes.

Restore is a state machine per tab, driven by `contributionAvailability` on every roster/machine
change:

```
restored ─► resolving ─► live
               │
               ├─► waiting(reason) ──(anchor arrives)──► live
               │     machine-unknown · machine-offline · roster-pending · session-unknown
               │     (session-unknown also offers "Reopen for project ‹dir›": a chat archived
               │      out of the list never comes back, and the reader must not be stuck)
               │
               └─► gone(reason)  — terminal, visible, with actions
                     session-ended       → "Reopen for project ‹dir›" (rebinds at project level
                                            when scope.min ≤ project; otherwise "Close")
                     not-installed       → "Open Plugin Store"
                     disabled-on-machine → "Open Plugin Store" (frame torn down at once, as today;
                                            the tab stays and says so instead of vanishing)
                     no-frame-bundle     → "Close" (this build cannot show it)
```

`live` is not terminal: a machine going offline or a plugin being disabled moves a live tab back to
`waiting` or on to `gone` through the same edges, tearing the frame down first.

`waiting` renders the tab with its title and description, and a centred line: the reason string
and the anchor it waits for ("Waiting for *Studio PC* to come online"). `gone` renders the same
with buttons. Durability by level is D3: the `session` → `gone(session-ended)` edge fires only
when the store holds the session with a terminal status (`ended`, or `dead` for a vendor that
refuses takeover). A session **absent** from the store waits rather than dying: the store has no
per-machine "session list arrived" marker, so at startup *absent* cannot be told from *not listed
yet*, and a wrong `gone` would be exactly the silent drop this design forbids. A
`machine`/`project`/`app` tab has no `gone` edge except `disabled`/`not-installed`/`no-frame-bundle`.

The dirty-save guard (`pluginSaves.ts`) keys on `PluginInstanceRef`. A dirty tab is never
serialized as dirty — the guard is in-memory and a restored tab starts clean, as today.

### 7. Daemon

- A `plugin.call` whose `plugin_level_of(context) < contribution.scope.min` is refused before any
  service sees it — one check in the shared dispatch (`plugins.rs`, where the enabled check already
  lives), so a client cannot call a project service with bare machine anchors. A partial chain
  (`sessionId` without `workspacePath`, `workspacePath` without `machineId`) is refused there too,
  with the sentence `resolve_context` uses today.
- `asset_studio/authz.rs::resolve_context` → `resolve_anchors`, matching on `plugin_level_of`
  rather than the tuple: `session` → the session's cwd and share role as now; `project` →
  `FsAuthorizer` on the directory as now. Both return the same `Workspace`. It is only ever reached
  at those two levels: every bundled service is `project..session`, so the dispatch check above has
  already refused `machine` and `app`. A future `machine`-level service authorizes with
  `FsAuthorizer::role_of` alone; no such service exists, so no such resolver is written now.
- `MachinePluginsResult` gains `supportedLevels: PluginScopeLevel[]` (`["machine","project",
  "session"]` from this daemon). `supportsProjectContext` stays for one release, always `true`, and
  is read by the client only when `supportedLevels` is absent: absent + `true` → `["project",
  "session"]`; absent + absent → `["session"]`.
- A roster from a daemon whose manifests predate `scope` (the field is absent) is completed by the
  client from its bundled copy of the same manifest (§2); a plugin the client does not bundle and
  the daemon does not scope is treated as `session..session`, the only level the old daemon served.
- The session level ignores `workspace_path` on the wire: the session's own cwd is authoritative,
  and comparing the two would turn path-normalisation differences into refusals.
- Enablement, config, secrets, `RelayPluginsHost`: unchanged.

### 8. Cleanup this makes possible

- Delete Pixel Studio (D7): `asepriteBridge.ts`, `legacyPixelContract.ts`, `asepriteFrame.tsx`,
  `pixelLegacyFrame.tsx`, the `pixel-legacy.json` fixture, `src-tauri/src/aseprite_export.rs`, the
  `testOnly` frame entry, its three e2e specs and scenarios, and the `aseprite` branches in
  `pluginPane.ts`/`pluginBundles.ts`/`pluginIcon.tsx`/`hostInstall.ts`. What stays is listed
  under PR 0 in §10.
- Delete `pluginProjects.ts`, `pluginHeaderActions.ts`' second filter, the Store's two open paths,
  `pluginContext.ts`'s `validPluginScope`.
- A build-time check (a vitest case in `pluginBundles.test.ts` that reads `plugins/*/manifest.json`)
  asserting every `editor`/`widget` contribution in a bundled manifest has a frame bundle and every
  bundle has a manifest — the three-registries mismatch becomes a red test instead of a silent
  "no frame".

### 9. Testing

- **Protocol:** `pluginLevelOf` classifies each of the four valid chains and refuses each partial
  one; `truncatePluginAnchors` per level; schema refuses `scope.min > scope.max` and an editor
  without `scope`; Go/Rust conformance regenerated.
- **Client unit:** `contributionAvailability` truth table with every reason reachable; the resolver
  truncates to `max`, prompts below `min`, never prompts from header/sidebar, re-checks after the
  picker; serializer round-trip for all four levels and refusal of a malformed payload; restore
  state machine per level with a scripted roster (machine unknown → offline → online; session
  present → absent); widget layer keeps one frame across an active-session switch; the seeding rule
  for `installedPlugins` (absent → seeded once; `[]` → never).
- **Rust:** `resolve_anchors` per level including `machine` (role only) and `app` (refused);
  `plugin.call` below `scope.min` refused; `supportedLevels` advertised; a manifest with `frame:
  "native"` and `runtime: "daemon"` deserialises.
- **e2e:** restart with an open `project` tab and the machine offline → placeholder names the
  machine → daemon returns → frame loads. A `session` tab whose session was archived → `gone` with
  "Reopen for project". An `app`-level widget survives a restart with no daemon. Every new or
  changed behaviour has a test that fails without it.

### 10. Delivery: a preparatory PR and three PRs

0. **Delete Pixel Studio** (D7) — its frame, bridge, fixture manifest, scenarios, e2e specs, and
   the `aseprite` branches in `pluginPane.ts`, `pluginBundles.ts`, `pluginIcon.tsx` and
   `hostInstall.ts`. Three things that carry its name are *not* Pixel Studio and stay:
   `asepriteDrafts.ts` (the legacy IndexedDB store Asset Studio migrates drafts *from*, with a
   passing e2e test), `paths.rs::migrate_pixel_studio` (a `plugins.json` data migration), and
   the `.aseprite` file-format code under `plugins/asset-studio/pixel/`. The browser download
   fallback in `platform/aseprite-export.ts` is renamed, not removed — Asset Studio's web export
   goes through it. Separate because it is in the way of every file PR 1 touches and reviews
   better as pure deletion.
1. **Vocabulary, manifest, resolver** — §1, §2 (except `icon`), §4, §5, §7 (authz +
   `supportedLevels`), and the bundled-manifest compat rule. No user-visible change beyond menus
   being computed from `scope` and the pet no longer reloading on chat switch. Until PR 3, an
   `app`-level widget is still gated by the active session's machine roster (the only enablement
   there is), through an explicit `rosterMachineId` on the frame target rather than by giving the
   widget a machine anchor it does not have.
2. **Persistence** — §6. The user's first priority, but it serializes PR 1's identity, so it goes
   second rather than serializing the XOR and migrating a week later.
3. **Availability layers and cleanup** — §3's `installedPlugins` with seeding, the Store UI, the
   `pluginWidgets` move, `contributionAvailability` replacing the remaining checks, the manifest
   `icon` field replacing `pluginIcon.tsx`'s tables, and §8's build-time registry test.

Each PR follows the repo's loop: own review, then an independent Codex pass on the pasted diff,
triage, then `gh pr merge` once `mergeable=MERGEABLE`.

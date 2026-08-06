# Local mode UX — Design Spec

**Date:** 2026-08-06
**Status:** Approved (design only — no implementation plan yet)
**Scope:** Make the desktop client fully usable with **no relay account**. The client connects to **exactly one `cadred` at a time**, at the persisted `daemonUrl`. Whether that daemon was started by the app (bundled) or by the user (`cadre up`) is invisible to the client.
**Components touched:** `desktop` (`@cadre/client`) **only**. No `protocol`, `daemon`, `relay`, `cli` or `transport` change.
**Companion spec:** `docs/superpowers/specs/2026-08-06-bundled-daemon-design.md` owns daemon bundling, spawning, service registration and lifecycle. This spec consumes nothing from it and provides one UI seam (§4.6).

---

## 1. Problem

Opening the desktop app forces relay sign-in. This is **not a missing feature** — the local
context, the direct-daemon transport, and the local-capable sidebar all exist and work. It is
an inverted gate, plus a set of surfaces that assume a relay account exists.

### 1.1 The gate (verified)

1. `store/context.ts:145-153` — `selectActiveRelayAccount(state)` returns `undefined`
   whenever the active context's `kind !== "relay"`.
2. `components/AppShell.tsx:30` — `const showLoginPanel = account === undefined && !isScenarioPage();`
3. `components/AppShell.tsx:64-68` — renders `<LoginPanel />` inside
   `<div className="absolute inset-0 z-10 bg-background/95">` over the dock container
   (`AppShell.tsx:62`).
4. `store/store.ts:237-239` — the store boots with exactly one context,
   `emptyContext("local", "local")`, and `active = { contextId: "local" }`.

On a fresh launch the active context is local, `selectActiveRelayAccount` is `undefined` by
construction, and the login overlay covers the dock **permanently**. The local context can
never dismiss it.

### 1.2 The consequences

- **The dock is unreachable in local mode** (the gate itself).
- **Every machine-scoped surface degrades**, because the `machines` map has exactly one
  producer: the relay registry. `AppShell.tsx:38-48` starts `createRelayRegistry` only when
  `account` is truthy, and `store/store.ts:350` (`setMachines`) / `:355-374`
  (`applyRegistryEvent`) are only ever called from that effect. In a local context the map is
  empty forever, so `MachineOverview`, the `AddProjectRow` machine picker and `MachineBadge`
  have nothing to work with.
- **`MachineOverview` is unreachable** — gated on `account` at `AppShell.tsx:59`.
- **Failure is invisible.** `connectLocal`'s catch (`store/controller.ts:180-193`) calls
  `setConnection("error", message)`; the only surface is a small red string in
  `ConnectionBar.tsx:45`, and the message is the useless `"websocket connection error"` thrown
  by `TransportClient.connect()` (`packages/transport/src/client.ts:44-51`).
- **Nothing auto-connects at boot.** Every `connect` / `switchContext` call site is
  user-driven: `ConnectionBar.tsx:41`, `RelayControls.tsx:74`, `WorkspaceRail.tsx:26` and
  `:42`, `AddWorkspaceDialog.tsx:57` and `:66`.
- **A GUI-spawned session is attributed to a machine that does not exist**:
  `spawnTo` defaults `machineId` to `"gui"` (`store/controller.ts:280`), which no machine entry
  will ever match (§4.2.3).

---

## 2. The idea, and the decisions

**The idea:** local mode already works; it is gated shut and under-furnished. Open the gate,
synthesize the one machine the local context has, hide the relay chrome that has nothing to act
on, and give the two failure states (no daemon / connect failed) a real panel.

**Explicitly not the idea:** local fan-out. An earlier revision of this spec connected the
client to several local daemons at once through `MultiMachineTransport`. That is reversed —
**one client, one daemon, one direct `TransportClient`.** `daemonUrl` stays a single scalar
setting, `machineId === "local"` stays a singleton sentinel, and `MultiMachineTransport` remains
relay-only.

| # | Decision |
|---|----------|
| D1 | **"Needs auth" is not "has no account."** A new selector answers *does the active context require a relay login to be usable?* The login overlay gates on that, never on `selectActiveRelayAccount`. |
| D2 | **One local daemon, one synthesized machine.** On a successful local connect the client writes exactly one entry into the local context's `machines` map: `{ machineId: "local", name: "This machine", online: true }`. It is cleared when the connection is not live. |
| D3 | **`machineId === "local"` remains a valid singleton sentinel.** It is also the daemon's own default (`machineId: options.machineId ?? "local"`, `packages/cli/src/host.ts:118`) and the `machineId` already recorded on every project a local user has added, so no data migration is needed anywhere. |
| D4 | **No settings migration.** `daemonUrl: string` (`store/store.ts:47`, default `"ws://127.0.0.1:7878"` at `:134`) is unchanged, as is `setDaemonUrl` (`:271`) and its Connection-settings input (`settings/ConnectionSettings.tsx:24-28`). The only new persisted field is `lastContextId` (§4.5). |
| D5 | **Hide relay-only UI, don't disable it.** Dead greyed-out relay controls on every screen are worse than one discoverable entry point. |
| D6 | **Exactly one relay entry point while no account exists:** a `Sign in` affordance in the workspace-rail footer. The rail's `+` and `AccountMenu` appear only once ≥1 account exists. |
| D7 | **`LoginPanel` is a modal, not a boot gate.** The component and `completeLogin()` are unchanged; only its host changes. |
| D8 | **Boot restores the last context and connects it**, routed through the existing `switchContext()`. |
| D9 | **The boot connect lives outside React**, in `src/main.tsx`, not in an `AppShell` effect (rationale in §4.5). |
| D10 | **`DaemonUnavailable` has two variants** — no daemon reachable at `daemonUrl`, and connect failed with a reason — plus a reserved `actions` seam so the companion spec's "Start daemon" button is a pure addition (§4.6). |
| D11 | **`"local"` beats `"gui"`.** The client has two "this machine" literals; §4.2.3 unifies them onto `"local"`. |

---

## 3. What this builds on

Nothing new is required from any other spec. The companion bundled-daemon spec is a *consumer*
of §4.6's `actions` seam, not a dependency of this one; if it never lands, everything here still
works with a user-run `cadre up`.

| Existing thing | Where | Reused for |
|---|---|---|
| `RelayContext.kind: "relay" \| "local"` and the per-context slices | `store/context.ts:34`, `:92-107` | the mode discriminant; unchanged |
| `switchContext(scope)` — disconnects, sets scope, branches on `context.kind` | `store/controller.ts:252-260` | the single transport-selection point; boot reuses it |
| `connectLocal()` — `engine.connect(daemonUrl)` → one `TransportClient` (mode `"direct"`, `packages/transport/src/client.ts:64-66`) then `client.hello` / `session.list` / `project.list` | `store/controller.ts:180-193` | the local transport, kept as-is apart from §4.2.1 and §4.6.1 |
| `platform.hasLocalDaemon` (`true` on tauri, `false` on web) | `platform/types.ts:6`, `platform.tauri.ts:7`, `platform.web.ts:5` | web-vs-desktop gating |
| `LegacyWorkspaceContents` — the local-capable sidebar body, auto-selected when `org === undefined` | `components/WorkspaceSidebar.tsx:49`, `:64-94` | the local sidebar; no change |
| `LoginPanel.completeLogin()` | `components/LoginPanel.tsx:84-88` | sign-in from the modal |
| Persisted `userId` / `name` (`gui-<random6>` default, editable as "Display name") | `store/store.ts:48-49`, `:132`, `:272-273`; `settings/ConnectionSettings.tsx:31-32` | the local `client.hello` identity; unchanged |
| `groupSessionsByMachine` + its "Unknown machine" fallback (`lastSeenAt: ""`) | `components/machine-overview.ts:8-35` | graceful degradation; the synthesized entry's shape |
| Settings persistence (`saveSettings(currentSettings(get))` after every setter) | `store/store.ts:205`, `:271-273` | persisting `lastContextId` |

---

## 4. The design (six work items)

### 4.1 L1 — Separate "needs auth" from "has no account"

New selector in `store/context.ts`, beside `selectActiveRelayAccount`:

```ts
export function selectRequiresRelayAuth(
  state: { active: ActiveScope; contexts: Map<ContextId, RelayContext>; relayAccounts: PersistedRelayAccount[] },
  options: { hasLocalDaemon: boolean },
): boolean
```

`true` in exactly two cases, `false` otherwise:

1. The active context exists and `kind === "relay"`, **and** no entry of `relayAccounts` has
   `relayUrl === active.contextId`. (Reachable after a sign-out race, or when a restored
   `lastContextId` names a relay whose account was purged — that context is selected but
   unauthenticated, so it genuinely needs a login.)
2. `options.hasLocalDaemon === false` **and** `relayAccounts.length === 0`. This preserves
   today's first-run behaviour for the **web** build target, where the local context is
   unreachable by construction and an account is the only path to a usable app.

A `kind: "local"` active context on a target with a local daemon therefore **never** requires
auth. A missing context returns `false` — that is a store condition, not an auth problem, and
must not resurrect the permanent overlay.

`AppShell` replaces line 30 with:

```ts
const requiresRelayAuth = useSessionState((s) => selectRequiresRelayAuth(s, { hasLocalDaemon: platform.hasLocalDaemon }));
const showLoginPanel = requiresRelayAuth && !isScenarioPage();
```

`isScenarioPage()` (`AppShell.tsx:16-18`) is **kept exactly as-is**. When the overlay does
render (case 1) it passes `defaultRelayUrl={active.contextId}` (`LoginPanel.tsx:47`) so the user
is not asked to retype the relay URL the app already chose. `AppShell` keeps `account` for the
registry effect (`AppShell.tsx:38-48`), which is correctly relay-scoped and unchanged.

### 4.2 L2 — The synthesized local machine

#### 4.2.1 Where it comes from

`MachineInfo` requires `machineId`, `name`, `online`, `lastSeenAt` and `capabilities`
(`packages/protocol/src/relay.ts:54-60`; `capabilities` has a zod `.default([])` but is
non-optional in the inferred TS type). The constant, in `store/controller.ts`:

```ts
const LOCAL_MACHINE: MachineInfo = {
  machineId: "local",
  name: "This machine",
  online: true,
  lastSeenAt: "",     // unknown; matches machine-overview.ts:29
  capabilities: [],   // see §6
};
```

`lastSeenAt: ""` is deterministic — no `Date.now()` — so scenarios and screenshots stay stable.

It is written at exactly two points, both inside `controller.ts`, so no component and no new
hook is involved:

- **`connectLocal`**, immediately after `setConnection("connected")` (`:185`):
  `store.getState().setMachines([LOCAL_MACHINE], "local")`.
- **`connectLocal`'s catch** and **`disconnectEngine`** (when the active context is local):
  `store.getState().setMachines([], "local")`.

Both pass the `"local"` context id explicitly rather than relying on `setMachines`' active-context
default (`store.ts:350-353`), so a relay context's machine map can never be clobbered.

`online` is always `true` for this entry: the map is populated only while the single direct
connection is live, and emptied otherwise. Per-machine offline state is a relay concept; locally,
"the daemon is down" is a *connection* state and is rendered by §4.6, not by an offline machine row.

#### 4.2.2 Audit of every `"local"` literal in the client

Complete list (non-test files). Two distinct sentinels are conflated in the codebase — a
**context id** and a **machine id**. Both stay `"local"`; only `AddProjectRow` changes.

| Site | Today | Becomes |
|---|---|---|
| `store/context.ts:34`, `:92` (`kind: "relay" \| "local"`) | the kind discriminant | **unchanged** |
| `store/store.ts:237-239` | boots `emptyContext("local", "local")`, `active = { contextId: "local" }` | **unchanged** |
| `store/store.ts:345` (`removeContext` fallback) | `{ contextId: "local" }` | **unchanged** |
| `store/controller.ts:270` (`disconnectContext` fallback) | `switchContext({ contextId: "local" })` | **unchanged** |
| `components/WorkspaceRail.tsx:18`, `:22-30` | one `Monitor` rail button, `localActive = active.contextId === "local"` | **unchanged** |
| `components/WorkspaceSidebar.tsx:482`, `:524`, `:535` (`AddProjectRow` machineId state + its two resets) | `useState("local")` | derive from the store: `machines[0]?.machineId ?? ""`; both resets use the same derived value. Resolves to `"local"` in a local context and to the first relay machine in a relay context — where the hard-coded `"local"` currently produces a `project.add` addressed to a machine the relay pool has no client for (`packages/transport/src/multi-machine.ts:92-96`). `Add` is disabled while `machineId === ""`. |
| `components/WorkspaceSidebar.tsx:502` | hard-coded `<SelectItem value="local">this machine</SelectItem>` above the mapped list at `:503-507` | **removed.** With §4.2.1 the mapped list already renders the local machine as `This machine`, so keeping the hard-coded row would put **two `SelectItem`s with `value="local"`** in one Radix `Select` — a duplicate-value bug. |
| `components/WorkspaceSidebar.tsx:574` (`canShare`) | `!!activeAccount && project.machineId !== "local" && machineKnown` | drop the `!== "local"` clause → `!!activeAccount && machineKnown`. The clause is dead: `activeAccount` is `undefined` in a local context, and in a relay context the map is written solely by the relay registry so a local project can never be `machineKnown` there. |
| `components/MachineBadge.tsx:7`, `:17` | `machine ? (machine.online ? "online" : "offline") : "local"` | **unchanged.** This `"local"` is a *display-state name* for any machine absent from the map, **not** an id test. With L2 a local project's badge correctly reads `online` + `This machine`. `MachineBadge.test.tsx` seeds no machines and still passes. |
| `scenarios/registry.tsx:118` | `setActiveScope({ contextId: "local" })` | **unchanged** |
| `scenarios/registry.tsx:1276` | `machineId="local"` prop on a `PathPicker` scenario | **unchanged** — `PathPicker` never reads the store (§4.2.4) |

#### 4.2.3 The `"gui"` machine id (D11)

`spawnTo` sends `machineId: machineId ?? "gui"` (`controller.ts:280`), and
`SessionSpawnControls.tsx:6` has `const LOCAL_MACHINE_ID = "gui"`. Nothing in `daemon`, `cli`,
`relay` or `transport` matches on `"gui"` (verified by grep).

**Is this still a bug under single-daemon?** It is not a *delivery* bug. `engine.send` forwards
to the one `TransportClient` (`engine/engine.ts:53-54` → `client.ts:60-62`), which writes the
frame to its socket and never reads `machineId`, so the spawn reaches the daemon and the session
starts. It **is** a display-correctness bug, and L2 makes it visible for the first time: the
daemon echoes `command.machineId` verbatim into the session summary
(`packages/daemon/src/manager.ts:262-263`), so every GUI-spawned session reports
`machineId: "gui"`, which cannot match the synthesized `"local"` entry and lands in
`groupSessionsByMachine`'s "Unknown machine" group (`machine-overview.ts:27-32`). Since §4.3
makes `MachineOverview` reachable in local mode, every session the user spawns would appear
under "Unknown machine" while sitting next to an idle "This machine" group.

So: **in scope, as a correctness fix for attribution and grouping — not as a broken spawn.**

- `controller.ts:280`'s fallback becomes `machineId ?? "local"`.
- `SpawnFlow.spawnCurrent()` passes `project.machineId` on the no-checkout path
  (`SpawnFlow.tsx:59`); it already passes `checkout.machineId` on the checkout path (`:56`).
- `SessionSpawnControls.tsx:6`'s `LOCAL_MACHINE_ID` becomes `"local"`.
- `controller.test.ts:345` asserts the old `machineId: "gui"` default and must be updated. The
  `controller.spawn("gui", …)` calls in `e2e.test.ts:54`, `approval.e2e.test.ts:67`,
  `multihuman.e2e.test.ts:58`, `roles.e2e.test.ts:64` and `turn.e2e.test.ts:59` pass the id
  explicitly, exercise daemon behaviour rather than grouping, and stay unchanged.

#### 4.2.4 Per-component verification

| Consumer | Verdict with one synthesized local machine |
|---|---|
| `MachineOverview.tsx` | **Works unchanged**, and is the main beneficiary: one "This machine" group with the local sessions, online dot at `:32-33`. Capability chips render only when `capabilities.length > 0` (`:37`), so `[]` is fine. Mirrored human sessions group here too, since the daemon's default `machineId` is `"local"` (`packages/cli/src/host.ts:118`). |
| `machine-overview.ts` | **Works unchanged.** Pre-fix `"gui"` sessions fall into "Unknown machine" (`:27-32`) — the graceful-degradation path (§7.4). |
| `MachineBadge.tsx` | **Works unchanged** (audit row). |
| `PathPicker.tsx` | **Works unchanged.** Never touches `s.machines`; takes `machineId` as a prop and calls `controller.browseDir`/`browseRoots` (`:30`, `:42`). Cosmetic only: the title reads `Browse {machineId}` (`:66`) → "Browse local". |
| `SpawnFlow.tsx` | **Works unchanged** apart from §4.2.3's explicit `machineId`. Its machine comes from `checkout?.machineId ?? project.machineId` (`:66`, `:141`). |
| `SessionSpawnControls.tsx` | **Not rendered by `AppShell`** (only by `SessionSidebar.tsx:22`, which the shell does not mount; it survives as a scenario surface). Only its `"gui"` constant changes; its `relayAccount ? … : …` split (`:32-46`) is left alone. |
| `WorkspaceSidebar` → `AddProjectRow` | **Needs the two audit-table edits** (`:482`/`:502`/`:524`/`:535`). |
| `WorkspaceSidebar` → `ProjectBlock` | **Works unchanged.** `machineOffline` dimming (`:575`, `:580`) is never triggered locally, since the entry is only present while online. `canShare` gets the one-clause edit. |
| `WorkspaceSidebar` → `AddCheckoutDialog` | **Works unchanged**, and unaffected: only reachable from `OrgWorkspaceContents`, which renders only when `org` is defined, i.e. a relay context. |
| `RelayControls` machine roster (`:78-113`) | Relay-only surface, hidden in local mode by §4.3. No change. |
| `ConnectionBar` transport chip (`:28-33`) | Already correct: `TransportClient.transportInfo()` returns `{ mode: "direct" }` (`client.ts:64-66`) and `:21` maps that to `Direct`. |

### 4.3 L3 — Hide relay-only UI; add exactly one sign-in entry point

Rule (D5/D6): a surface that can only act on a relay account is **absent** when
`relayAccounts.length === 0`, not present-and-disabled. `relayAccounts.length === 0` — not
`selectActiveRelayAccount === undefined` — is the condition, so a signed-in user merely
*viewing* the local context keeps their relay affordances.

| Surface | Today | Change |
|---|---|---|
| `RelayControls` | rendered unconditionally at `ConnectionBar.tsx:35`; with no account it shows a bare relay-URL / invite-code / display-name join form (`RelayControls.tsx:116-128`) | render only when `relayAccounts.length > 0`. The join form is superseded by the rail sign-in affordance (D6). |
| relay sub-block in `settings/ConnectionSettings.tsx:35-49` (the relay-only toggle) | conditional on `account` | condition becomes `relayAccounts.length > 0 && account` — hidden whenever no account exists, and while the local context is active (the toggle mutates a specific account). The daemon-URL input (`:24-28`), display name (`:30-33`) and status line (`:51-53`) are unchanged: they are local mode's own settings. |
| relay account list in `WorkspaceRail.tsx:35-44` | `relayAccounts.map(...)` | **no code change** — renders nothing when empty. Listed for completeness. |
| rail `+` add-workspace button (`WorkspaceRail.tsx:46-54`) | always rendered; its dialog auto-opens `LoginPanel` because `addingRelay` defaults to `relayAccounts.length === 0` (`AddWorkspaceDialog.tsx:35`) | render only when `relayAccounts.length > 0`; otherwise it is a second sign-in entry point, violating D6 |
| `AccountMenu` (`WorkspaceRail.tsx:57-59`) | always rendered; shows a disabled `No relay accounts` item (`AccountMenu.tsx:37`) | the rail footer renders `AccountMenu` when `relayAccounts.length > 0`, else the new `Sign in` affordance |
| **new** rail-footer `Sign in` | — | a rail button, `aria-label="sign in"`, opening the login modal (§4.4). *Persistent* means it always occupies the footer slot in the no-account state — never hidden by connection state, errors, or active context. |
| `SharePanel` / `ShareDialog` entry points | `SharePanel` is only reachable from inside `RelayControls` (`RelayControls.tsx:107-109`), so it disappears with it. `ShareDialog`'s entry is the Share button gated on `canShare` (`WorkspaceSidebar.tsx:574`, `:586`), which already requires an active relay account | **no edit needed** beyond §4.2.2's one-clause simplification. Verified; recorded so nobody re-does it. |
| `MachineOverview` | gated on `account` (`AppShell.tsx:59`) | gate on the active context's `connection === "connected"`. The panel lists machines and their sessions, meaningful exactly when a context is live; nothing about it is relay-specific. |

Intended first-run desktop screen: rail (local icon + `Sign in`), local sidebar
(`LegacyWorkspaceContents` → `Add project...` with `This machine` preselected), machine overview
showing `This machine` once connected, dock, and a `ConnectionBar` showing `ws://127.0.0.1:7878`,
a status dot and a `Direct` transport chip — no relay chrome anywhere.

### 4.4 L4 — `LoginPanel` becomes a modal

`LoginPanel` itself is **unchanged**: `completeLogin()` (`LoginPanel.tsx:84-88`) already does
`addRelayAccount` + `ensureContextForAccount` + `setActiveScope({ contextId })`, and it already
accepts `defaultRelayUrl` / `onLogin` (`:47`, `:52`), which `AddWorkspaceDialog` uses today
(`:123`).

- **New host:** a small `LoginDialog` wrapper (`Dialog` / `DialogContent` from
  `components/ui/dialog.js`, matching `AddWorkspaceDialog.tsx:103`) rendering `<LoginPanel />`
  with `aria-label="sign in"`. Opened by the rail `Sign in` affordance, closed on success (its
  `onLogin` performs the default `completeLogin` behaviour, then closes) or by dismissal.
- **The `absolute inset-0 z-10` overlay in `AppShell.tsx:62-69` stays**, but only for L1's two
  cases (unauthenticated relay context; web with no accounts) — a genuine gate there, because
  there is nothing behind it to use. It is unreachable from local mode.
- `AddWorkspaceDialog`'s embedded `LoginPanel` (`:123`) is untouched.

One implementation, three hosts, no duplicated logic.

### 4.5 L5 — Boot: `lastContextId` + auto-connect

**One new persisted field.** `SessionState` (`store/store.ts:46-103`) and `PersistedSettings`
(`:107-118`) gain `lastContextId?: string`. Nothing is removed; `daemonUrl` and `setDaemonUrl`
stay exactly as they are (D4), so there is **no settings migration**.

`lastContextId` is written by **`setActiveScope`** (`store.ts:349`), which becomes
`set({ active, ...projectActive(get().contexts, active) }); saveSettings(currentSettings(get));`
— the single point every switch funnels through (`switchContext` calls it at
`controller.ts:254`). `removeContext` (`:342-348`) also mutates `active` directly on its fallback
and must persist there too. Only the context id is persisted; the workspace is re-derived from
pins (step 2 below).

New `src/store/boot.ts`:

```ts
export function bootConnect(
  store: StoreApi<SessionState>,
  controller: Controller,
  platform: Pick<Platform, "hasLocalDaemon">,
): Promise<void>
```

Resolution, deterministic, in order:

1. `wanted = state.lastContextId`.
2. `wanted` is a relay id with a matching persisted account → connect that scope, adding
   `workspaceId: pinnedWorkspaces.find((p) => p.relayUrl === wanted)?.workspaceId` (undefined is
   legal — `OrgWorkspaceContents` falls back to `org.workspaces[0]`, `WorkspaceSidebar.tsx:116`).
3. `wanted === "local"` (or absent) and `platform.hasLocalDaemon` → connect `{ contextId: "local" }`.
4. else `relayAccounts[0]` exists → connect it (the web path).
5. else → **return without connecting.** The web target then shows L1 case 2's login overlay
   (today's behaviour); the desktop target shows §4.6's *no daemon* variant once the failed
   connect settles.

Every branch goes through `controller.switchContext(scope)`, which already calls
`ensureContextForAccount` for relay scopes (`controller.ts:256`), and the local context always
exists (`store.ts:237-239`), so no context bootstrapping is needed here.

**Called from `src/main.tsx`** — `void bootConnect(store, controller, platform)` after
`createController(...)` (`main.tsx:14-19`), alongside `createRoot(...).render(...)`. Not from a
React effect (D9), which buys three things with no new flag:

- **No StrictMode double-connect.** `main.tsx:22` wraps the tree in `React.StrictMode`, which
  double-invokes render and effects; a module-level call is unaffected. An `AppShell` effect
  would connect twice, and because `switchContext` begins with `await disconnectEngine()`
  (`controller.ts:252-253`) the two runs would interleave into a connect→disconnect race.
- **No scenario contamination.** The scenarios app has its own entry
  (`src/scenarios/main.tsx`) rendering `SCENARIOS[i].render()`; it never imports `src/main.tsx`.
  Scenarios keep seeding connection state synchronously and never dial a socket.
  `isScenarioPage()` stays needed only for the login overlay.
- **Testability.** All three dependencies are arguments, so a vitest test drives it with a real
  store and a stub controller — no DOM, no timing.

Defence in depth: `bootConnect` keeps a module-level `let started = false` and returns
immediately on a second call.

### 4.6 L6 — `DaemonUnavailable`: two states

#### 4.6.1 One contained `connectLocal` change

`connectLocal`'s catch currently does `setConnection("error", err.message)`, and the only string
`TransportClient.connect()` ever rejects with is the literal `"websocket connection error"`
(`packages/transport/src/client.ts:48`) — a string with no diagnostic value that today lands in
`ConnectionBar.tsx:45` as red noise. Suppress that one known-empty sentinel at the single site
that knows the transport threw it:

```ts
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  setConnection("error", message === "websocket connection error" ? undefined : message);
  store.getState().setMachines([], "local");
}
```

This is not diagnostic parsing: `TransportClient` is this repo's own code and that string is its
only rejection value. The result is the clean two-state split below — the common "nothing is
listening" case carries no reason, and anything else (a malformed `daemonUrl`, which makes the
`WebSocket` constructor throw synchronously; any unexpected engine error) carries a real one.

#### 4.6.2 The component

**New component** `components/DaemonUnavailable.tsx`:

```tsx
export function DaemonUnavailable({
  variant,   // "no-daemon" | "failed"
  url,       // the daemonUrl that was tried — required for both
  reason,    // "failed" only, rendered verbatim; required there, absent for "no-daemon"
  onRetry,
  actions,   // reserved seam — see below
}: { … }): ReactElement
```

| Variant | When | Content |
|---|---|---|
| **`no-daemon`** | `connection === "error"` and `connectionError === undefined` — nothing answered at `daemonUrl` | Heading "No daemon reachable"; a line explaining CADRE talks to a `cadred` on this machine; the **`url` in monospace** (so a mistyped Connection setting explains itself); the copyable command **`cadre up`** (verified: `cadre up [--port <n>]`, default port 7878 — `packages/cli/src/cli.ts:37`, `:54-56`); a **Retry** button (`aria-label="retry daemon connection"`) calling `onRetry`. No reason line. |
| **`failed`** | `connection === "error"` and `connectionError` is a string | Heading "Couldn't connect to the daemon"; the `url` in monospace; **`reason` rendered verbatim** in muted secondary text; the same **Retry** button. No `cadre up` line — the connection was refused for a stated reason, and starting another daemon is not the indicated fix. |

`onRetry` is `() => void controller.connect()`. With the active context local that is exactly
`connectLocal` (`controller.ts:263`), so retry needs no new machinery.

**Where it renders.** In `AppShell`'s dock container (`AppShell.tsx:62-69`), as an
`absolute inset-0` overlay in the same slot as the login overlay, only when the active context is
local **and** `connection === "error"`. Explicitly **not** rendered on `"disconnected"` (the user
pressed Disconnect, or boot declined to connect — an error panel would be a lie), `"connecting"`
or `"reconnecting"` (the `ConnectionBar` dot already says so), or `"connected"`.

It is not a trap: the rail and sidebar live outside that container and stay interactive, and it
disappears as soon as the connection succeeds.

#### 4.6.3 The designated seam for "Start daemon" (D10)

The companion spec's only UI is a button in this panel — "Start a daemon" for `no-daemon`, and
whatever resolution it offers for `failed`. The `actions` prop **is** that seam: spec #2 renders
`<DaemonUnavailable … actions={<StartDaemonButton … />} />` and **changes nothing inside
`DaemonUnavailable`** — this component owns layout and copy, the caller owns capability.
`DaemonUnavailable` must therefore contain **no** platform detection, no process logic, and no
import from `platform/*` or `daemon/*`; its only behaviour is `onRetry`. Stated explicitly so the
addition stays additive.

---

## 5. Testing & verification

Per `CLAUDE.md` and `docs/gui-dev-framework.md`: scenarios live in
`packages/client/src/scenarios/registry.tsx` (append to `SCENARIOS`; seed **only** through real
store actions from `scenarios/seed.ts` so fixtures can't drift), `pnpm --filter @cadre/client
test:e2e` runs the headless Playwright gate (`e2e/scenarios.spec.ts` /
`e2e/interactions.spec.ts`, waiting on `html[data-scenario-ready=true]` via `e2e/_ready.ts`), and
`pnpm --filter @cadre/client screenshots` renders one PNG per scenario into
`packages/client/screenshots/` to be read.

**Scenario pages must keep working.** `isScenarioPage()` (`AppShell.tsx:16-18`) stays, and D9
keeps `bootConnect` out of the scenarios entry, so no scenario ever opens a socket. New scenarios
use `renderApp(store, controller)` (`registry.tsx:133`) so they exercise the real shell.

| Scenario id | Seed | Playwright assertions |
|---|---|---|
| `local-boot` | local context active, `connection: "connected"`, one machine `{ machineId: "local", name: "This machine", online: true }`, one session with `machineId: "local"`, one project | `getByLabel("relay login")` **not** visible; dock visible; `getByLabel("machine overview")` visible showing "This machine" with that session (and **no** "Unknown machine" group); transport chip reads `Direct`; `getByRole("button", { name: "Relay" })` **absent**; `getByRole("button", { name: "sign in" })` visible; `add workspace` and `accounts` buttons **absent** |
| `local-daemon-unreachable` | local context, `connection: "error"`, **no** `connectionError`, empty machines map | "No daemon reachable"; `ws://127.0.0.1:7878` in monospace; the `cadre up` command; clicking `retry daemon connection` calls `controller.connect()` (asserted through the scenario controller stub); login overlay **not** shown; rail shows `sign in` |
| `local-daemon-failed` | local context, `connection: "error"`, `connectionError: "invalid url scheme"` | "Couldn't connect to the daemon"; the reason text verbatim; the URL; **no** `cadre up` line |
| `local-sign-in-modal` | as `local-boot` | click `sign in` → a dialog labelled `sign in` containing the `relay url` input (`LoginPanel.tsx:361`); dismissible; dock still behind it |
| `local-relay-ui-absent` | as `local-boot`, `SettingsModal` open on the Connection tab | `getByLabel("daemon url")` and `getByLabel("display name")` visible; `getByLabel("relay-only (hide IP from peers)")` **absent** |

`@cadre/client` unit tests:

- `selectRequiresRelayAuth`: relay-context-without-account → `true`; relay-context-with-account →
  `false`; local context with `hasLocalDaemon: true` → `false`; missing context → `false`; and
  **`hasLocalDaemon: false` with no accounts → `true`**. That last case is the only thing
  preserving the web build's first-run gate (§7.1) and is not optional.
- `connectLocal`: on success writes exactly one machine into the `"local"` context and leaves
  other contexts' maps untouched; on failure clears it and stores `connectionError === undefined`
  for the `"websocket connection error"` rejection, and the verbatim message for any other.
- `setActiveScope` persists `lastContextId` into `localStorage["cadre.settings"]`;
  `removeContext` of the active context persists the `"local"` fallback.
- `bootConnect`: (a) no `lastContextId` → local; (b) relay `lastContextId` with a matching account
  and a pin → `switchContext({ contextId, workspaceId })`; (c) relay `lastContextId` without an
  account → local; (d) `hasLocalDaemon: false` with no accounts → `switchContext` never called;
  (e) a second call is a no-op.
- `spawnTo` with no `machineId` sends `machineId: "local"` (replaces `controller.test.ts:345`).
- `AddProjectRow` renders exactly one option per store machine and none hard-coded; `Add` is
  disabled when the store has no machines.

Existing tests/screenshots to update, not to work around: `controller.test.ts:345`, and any test
asserting the old `showLoginPanel` behaviour. Existing screenshots for `disconnected` and
`connected-empty` will change (the `Relay` button, `+` and `@` disappear) — the intended diff;
pixel diffing is not in the gate (`docs/gui-dev-framework.md`, Notes).

Final gate: `pnpm --filter @cadre/client test`, `pnpm --filter @cadre/client test:e2e`, and
reading the new screenshots.

---

## 6. Out of scope

- **Any change to `packages/transport`.** The client keeps using `TransportClient` for local mode
  exactly as today; `MultiMachineTransport` stays relay-only and is not touched.
- **Multi-daemon local mode / local fan-out.** One client connects to one daemon. Reversed by
  decision; see §2.
- **Daemon bundling, spawning, service registration, OS-login auto-start, keypair exclusivity and
  lifecycle** — all owned by `docs/superpowers/specs/2026-08-06-bundled-daemon-design.md`. This
  spec provides only §4.6.3's `actions` seam.
- **A UI for adding, removing or choosing between daemons.** `daemonUrl` remains a single text
  input in Connection settings (`ConnectionSettings.tsx:24-28`).
- **Machine capability advertisement over the direct WebSocket.** The local machine carries
  `capabilities: []`; advertising the daemon's real `availableVendors()`
  (`packages/cli/src/host.ts:114`) needs a new protocol message + daemon change. Consequence to
  accept: `SpawnFlow`'s vendor list stays the hard-coded `claude`/`codex` pair
  (`SpawnFlow.tsx:101-102`) in local mode, as today.
- **Reworking `ConnectionBar`'s Connect semantics or its URL label** (§7.2).
- **Persisting the full active scope.** Only `lastContextId` is persisted; the workspace is
  re-derived from pins (§4.5 step 2).
- **Both bugs in Appendix A.** Recorded, not fixed here.
- **OS-keychain secret storage** (multi-relay spec D8) — unchanged.

---

## 7. Risks / open questions

1. **Web target regression.** L1 case 2 is the only thing preserving the web build's first-run
   login gate. It must be unit-tested with `hasLocalDaemon: false` (§5), or the PWA ships an
   empty, unusable shell.
2. **`ConnectionBar` is context-blind, in two ways.** Its Connect button always calls
   `controller.connect()` (`ConnectionBar.tsx:41`) regardless of the active context, so pressing
   it in a relay workspace tears down the relay pool and builds a local connection; and its label
   always shows `s.daemonUrl` (`:19`, `:27`) even in a relay context. With boot auto-connect and
   §4.6's Retry both routed correctly, this is the one remaining control that can connect the
   wrong context. The fix is one line — `controller.switchContext(active)` — but it changes
   relay-mode behaviour, so it is deliberately deferred. Top follow-up.
3. **No useful failure reason for the common case.** §4.6.1 deliberately drops the transport's
   `"websocket connection error"` string rather than showing it, so the `no-daemon` panel states
   the situation without a cause. That is the honest presentation given what the transport
   produces; a real reason requires better errors from `TransportClient` (a `@cadre/transport`
   change, out of scope — see also Appendix A.2).
4. **Sessions spawned before §4.2.3 lands** keep `machineId: "gui"` in a live daemon's session
   list, so a freshly upgraded client shows an "Unknown machine" group alongside "This machine"
   until those sessions end. Cosmetic and self-healing; not worth a migration.
5. **"Sign in" wording vs. multi-account reality.** Once one account exists the footer flips to
   `AccountMenu`, and adding a second relay is only reachable through the rail's `+` → "Add a
   relay..." (`AddWorkspaceDialog.tsx:120`). Intentional (D6), but if feedback says adding a
   second account is hidden, the fix is an "Add relay account" item inside `AccountMenu`, not a
   second always-on button.

---

## 8. Implementation handoff — repo orientation

> Per `CLAUDE.md`: **Claude implements; Codex reviews.** Do not hand implementation to Codex.
> Each task gets Claude's own review, then one independent Codex pass
> (`codex review --uncommitted`, or `mcp__codex__codex` / `codex exec` with excerpts pasted in
> — its sandbox cannot reliably read this repo), `model: "gpt-5.6-sol"`, read-only, asking for a
> specific defect list. Triage every finding against the source before acting on it; Codex
> asserts wrong things confidently. Conventional Commits — scope `desktop` for every task; no AI
> co-author trailers. View every GUI change via the framework (`screenshots` → Read the PNGs)
> before claiming it works.

Suggested task order, each independently reviewable. All six are `desktop`; there is no
`transport` task.

- **T1** — L1 gate: `selectRequiresRelayAuth` + the `AppShell.tsx:30` swap (§4.1).
- **T2** — the synthesized local machine: `LOCAL_MACHINE`, the two `setMachines` call sites in
  `controller.ts`, and the `connectLocal` error normalization (§4.2.1, §4.6.1).
- **T3** — sentinel edits: `AddProjectRow`, `canShare`, and the `"gui"` → `"local"` fix
  (§4.2.2–4.2.3).
- **T4** — relay-UI hiding, the `MachineOverview` gate, and `LoginDialog` (§4.3, §4.4).
- **T5** — `lastContextId` persistence + `bootConnect` + the `main.tsx` call (§4.5).
- **T6** — `DaemonUnavailable` (both variants) and its `AppShell` mount (§4.6.2).
- **T7** — scenarios + e2e + the unit tests (§5).

**Files this spec touches** (all under `packages/client/`):

- `src/store/context.ts` — `selectRequiresRelayAuth` (§4.1).
- `src/store/store.ts` — add `lastContextId` to `SessionState` and `PersistedSettings`; persist it
  in `setActiveScope` (`:349`) and `removeContext` (`:342-348`) (§4.5).
- `src/store/controller.ts` — `LOCAL_MACHINE` + `setMachines` on connect/failure/disconnect;
  error-string normalization; `spawnTo` fallback (`:280`) (§4.2.1, §4.2.3, §4.6.1).
- `src/store/boot.ts` *(new)* + `src/main.tsx` (§4.5).
- `src/components/AppShell.tsx` — overlay gate, `MachineOverview` gate, `DaemonUnavailable` mount
  (§4.1, §4.3, §4.6.2).
- `src/components/ConnectionBar.tsx` — conditional `RelayControls` (§4.3).
- `src/components/WorkspaceRail.tsx` — conditional `+` / `AccountMenu`; `Sign in` affordance +
  `LoginDialog` host (§4.3, §4.4).
- `src/components/settings/ConnectionSettings.tsx` — relay sub-block condition only (§4.3).
- `src/components/WorkspaceSidebar.tsx` — `AddProjectRow` (`:482`, `:502`, `:524`, `:535`) and
  `canShare` (`:574`) (§4.2.2).
- `src/components/SpawnFlow.tsx` (`:59`), `src/components/SessionSpawnControls.tsx` (`:6`) —
  explicit `machineId` (§4.2.3).
- `src/components/DaemonUnavailable.tsx` *(new)* and the `LoginDialog` wrapper (§4.4, §4.6.2).
- `src/scenarios/registry.tsx`, `src/scenarios/seed.ts`, `e2e/scenarios.spec.ts`,
  `e2e/interactions.spec.ts` (§5).

**Commands**

- Client unit: `pnpm --filter @cadre/client test`
- E2E gate: `pnpm --filter @cadre/client test:e2e`
- Screenshots: `pnpm --filter @cadre/client screenshots` (then Read
  `packages/client/screenshots/*.png`)
- Typecheck/build: the package's own `typecheck` / `build` scripts.

---

## Appendix A — Pre-existing bugs found during design (out of scope)

Both were found while designing this spec, neither is caused by it, and neither is fixed here.
Recorded so the analysis is not lost.

### A.1 `project.list.result` wipes the projects map under fan-out

**This affects shipped relay fan-out today**, and is unrelated to local mode now that local mode
is single-daemon.

`store/store.ts:435-441` handles `project.list.result` as a **full replacement**:

```ts
case "project.list.result": {
  get().patchContext(contextId ?? get().active.contextId, (ctx) => {
    ctx.projects = new Map<string, ProjectInfo>();
    for (const p of event.projects) ctx.projects.set(p.projectId, p);
  });
  break;
}
```

But `MultiMachineTransport.send()` **broadcasts** `project.list` to every pooled client
(`packages/transport/src/multi-machine.ts:97-106`). With two or more machines online, each answers
with its own `project.list.result`, and each result erases the previous machine's projects — so a
relay user with two paired machines sees only whichever daemon replied last.

**Fix sketch.** Merge per `machineId` instead of replacing:

1. Delete existing entries whose `machineId` appears in the incoming batch, then insert the batch.
   `ProjectInfo.machineId` exists (`packages/protocol/src/vcs.ts:31`), so the affected machine set
   is derivable from the event alone.
2. An empty batch identifies no machine and is therefore a no-op. Stale entries for a machine that
   dropped every project are cleaned up by the `project.lifecycle` `removed` events the daemon
   already emits (`store.ts:442-457`).
3. Add `removeMachineProjects(machineId, contextId?)` — the projects analogue of the existing
   `removeMachineSessions` (`store.ts:375-387`) — and call it from `reconcileFanout` next to
   `removeMachineSessions` (`store/controller.ts:101`) when a machine leaves the pool.

Needs its own tests: two batches from two machines both survive; a third batch from machine A
replaces only A's entries; `removeMachineProjects` drops only that machine's.

### A.2 `TransportClient.connect()` has no timeout

`packages/transport/src/client.ts:39-58` resolves on `open` and rejects on `error`:

```ts
socket.addEventListener("open", () => resolve(), { once: true });
socket.addEventListener("error", () => { this.connectErrored = true; reject(new Error("websocket connection error")); }, { once: true });
```

There is no timer. A browser rejects promptly on a refused connection, so the ordinary
"daemon isn't running" case reaches §4.6's panel. But a **black-holed** host (firewall DROP, a
TCP-accepting process that never completes the WebSocket handshake) fires neither event, leaving
the promise pending forever — `connection` stays `"connecting"` and no panel ever appears. For a
`127.0.0.1` target this is low-likelihood, which is why it is recorded rather than fixed; it
matters more for the relay-mode `RelayTransportClient` paths that share the pattern. The fix is a
`connectTimeoutMs` option that rejects with a distinguishable error — a `@cadre/transport` change.

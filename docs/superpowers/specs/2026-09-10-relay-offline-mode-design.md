# Relay offline mode — Design Spec

**Date:** 2026-09-10
**Status:** Approved (design only — implementation plan follows)
**Scope:** Make a **relay workspace** usable while its relay is unreachable: remote machines and
sessions render from a persisted snapshot, read-only; the machine the user is sitting at keeps
working through a direct loopback connection to its daemon; every relay-dependent control is
disabled in place under one "Relay network disconnected" indicator.
**Components touched:** `desktop` (`@cadre/client`) and `transport` (`@cadre/transport`, one
option already present is exercised in a new way). No `protocol`, `cadred`, `relay` or `cli`
change.
**Companion specs:** `2026-08-06-local-mode-ux-design.md` (the local context; this spec reverses
two of its sentences, §2), `2026-08-24-machine-permission-grid-design.md` (`MachineAccessStatus`,
whose "no relay at all" rung this generalises).

---

## 1. Problem

A relay workspace whose relay is down is a stale-or-empty app with no explanation.

### 1.1 What the client does today (verified)

1. Relay connectivity is modelled only as `ConnectionState` (`store/context.ts:49`) plus an
   exponential redial (`store/controller.ts:1801-1827`). There is no `degraded` state anywhere.
2. The fan-out dial reports `connected` **the instant the pool is created**
   (`controller.ts:4053-4056`), before any machine has joined — `MultiMachineTransport.connect()`
   is a no-op (`packages/transport/src/multi-machine.ts:144`). So a relay context with a dead
   relay shows a green connection for as long as the window is open.
3. The only visible signals are a dot in Workspace settings
   (`components/workspace/ConnectionSection.tsx`), the empty-sidebar sentence
   (`ChatList.tsx:218-224`, which a stale roster never triggers), and the
   `MACHINE_LIST_UNAVAILABLE` Problems entry raised when `GET /machines` exhausts its four
   attempts (`relay/registry.ts:40-46`, `AppShell.tsx:494-554`). The overlay-grade treatment is
   hard-gated to the local context (`AppShell.tsx:102`).
4. **Nothing relay-side is cached.** Machines, sessions, projects, the org tree and transcripts are
   all refetched on connect. The only persisted fallbacks are `PinnedWorkspace.name`
   (`context.ts:303-320`), `machineNames` (`store.ts:936`), pins, drafts and selection memory.
5. **In a relay workspace the local machine is reached through the relay.** The reconciler
   (`controller.ts:2010-2059`) dials every `online` roster row through the pool, and the pool
   builds one `RelayTransportClient` per machine (`multi-machine.ts:568-581`). Relay down ⇒ roster
   empty ⇒ nothing dialled — including the box the user is sitting at, whose daemon is running
   and reachable at `daemonUrl`.
6. The daemon already knows which relay-minted id it is on each relay: `daemon.info` reports one
   `(relayUrl, machineId)` binding per enrolment, read by `useThisMachineId`
   (`components/ThisMachineBadge.tsx:28-38`). A loopback connection resolves to the `owner`
   role (`crates/cadre-daemon/src/manager.rs:1368-1370`).
7. Read-only rendering exists: `ReadOnlyTranscript` (`components/transcript/Transcript.tsx`,
   used by `ArchivedSessionView`) and the `composerReason` ladder in `SessionPanel.tsx:66-116`.
   The sidebar has a degradation vocabulary — `HostGroup.known: boolean` ("a report of sessions
   that exist, not an offer", `session-list.ts:110-116`) and `HostCategories {online, offline}` —
   and `MachineNewChatButton` already refuses on `known: false`.

### 1.2 The consequences

- Opening a relay workspace with the relay down shows an empty sidebar and a green dot.
- Losing the relay mid-session wipes the sidebar (`onStatusChange`, `controller.ts:1832-1885`)
  and leaves every open panel unable to say why.
- The user cannot start or drive a session on their own machine until the relay returns, even
  though the daemon is up and the sessions are running.
- Every relay-only control stays live and fails on click.

---

## 2. The idea, and the decisions

**The idea:** treat relay reachability as a state of its own, seed the relay context from a
snapshot when the relay cannot answer, and let the one machine that can be reached without the
relay be reached without it.

**Two sentences of the local-mode spec are reversed, on purpose and narrowly:**

- *"Hide relay-only UI, don't disable it"* (local-mode D5) was written for a context that has
  **no account** and never will have one on that screen. Here the controls will work again the
  moment the relay returns, and hiding them would re-lay the screen on every blip. So they are
  **disabled in place**, each with the same tooltip.
- *"`MultiMachineTransport` remains relay-only"* is relaxed for exactly one member: the pool may
  hold a loopback client for **this machine**, and only while the relay is offline. Local fan-out
  across several daemons stays out of scope.

| # | Decision |
|---|----------|
| D1 | **Reachability is a first-class per-context state**, `relayReachability: "unknown" \| "online" \| "offline"`, driven by the registry (§4.1). `connection` keeps its transport meaning; the bar, the gating and the seeding read `relayReachability`. |
| D2 | **The registry is the authority.** It is already the one per-relay component with a snapshot fetch and a long-lived socket; no new probe. |
| D3 | **Loopback bypass for this machine only, only while offline.** The reconciler dials the daemon's bound `machineId` for the active relay through the pool's existing `clientFactory` seam, which returns a plain loopback `WebSocketTransportClient` for that id (§4.2). Never a LAN guess at another machine. |
| D4 | **One route per machine at a time.** On recovery the loopback client is removed and the relay client dialled; the two never coexist, so no event is delivered twice (§4.5). |
| D5 | **Snapshot, not cache-as-source.** A live answer always wins: the seed is applied only while the context's maps are empty, and `setMachines` from the registry replaces it wholesale (§4.3). |
| D6 | **Seeded rows are `known: false`.** The sidebar's existing vocabulary carries the whole degradation: OFFLINE grouping, no New Chat offer, `title` explaining why. |
| D7 | **Transcripts are cached only for sessions opened in this window**, capped, and only when `ConfigStore.external` (desktop). Browser mode caches metadata only (§4.3). |
| D8 | **Drop keeps, it does not clear.** `online → offline` leaves `machines`/`sessions`/`projects` in place as the seed rather than emptying them (§4.5). |
| D9 | **Disable in place, one selector.** `selectRelayOffline(state)` is the single gate every relay-only surface reads; hidden only where there is genuinely nothing to show (presence). |
| D10 | **No TTL.** A week-old snapshot with "as of <date>" on screen beats an empty one. Sign-out / server removal deletes it. |
| D11 | **Nothing in the local context changes.** `relayReachability` is never set there and `selectRelayOffline` is `false` by construction. |

---

## 3. Out of scope

- Dialling remote machines outside the relay (LAN discovery, direct WebRTC without signalling).
- Making the loopback route the permanent path for this machine (the "always direct" option).
  It has identity-stamping implications for shared sessions and is a separate decision.
- Queueing prompts against a cached remote session for later delivery.
- Caching archives or key material; archive reads still need the relay.
- Daemon-side changes. The daemon already keeps running and already trusts loopback.

---

## 4. Design

### 4.1 Relay reachability

**Type** (in `store/context.ts`, on `RelayContext`):

```ts
export type RelayReachability = "unknown" | "online" | "offline";
// RelayContext gains: relayReachability: RelayReachability; relayOfflineSince?: number;
```

**Producer:** `createRelayRegistry` gains an `onReachability(state: RelayReachability)`
callback. It fires:

| Event | Emits |
|---|---|
| `start()` snapshot succeeds | `online` |
| `start()` exhausts its attempts (the existing throw) | `offline` |
| registry socket `connect` | `online` |
| registry socket `disconnect` / `connect_error` | `offline` |
| `refresh()` succeeds | `online` |

`unknown` is the initial value and is never emitted; it exists so a normal boot does not flash
the bar before the first answer. The `AppShell` effect that owns the registry
(`AppShell.tsx:494`) forwards the callback to a new store action
`setRelayReachability(contextId, state)`, which also stamps `relayOfflineSince` on the first
`offline` and clears it on `online`.

**Selectors** (in `store/context.ts`, projected like the rest of `ActiveProjection`):

```ts
selectRelayReachability(state): RelayReachability   // "unknown" for a local context
selectRelayOffline(state): boolean                   // relayScoped && reachability === "offline"
selectBoundLocalMachineId(state, bindings): string | undefined
```

`selectBoundLocalMachineId` is `useThisMachineId`'s body lifted out of React so the controller
can read it; the hook becomes a one-line wrapper. Bindings come from the local-daemon probe
(`daemon/useLocalDaemon.ts`, a 10 s poll of the sidecar, exposed through `LocalDaemonProvider`):
an `AppShell` effect mirrors `daemon.status?.info?.bindings` into a new `daemonBindings` field on
the store root, since the reconciler cannot call a hook. The probe does not exist in a browser
tab (`useLocalDaemonControls().status` never settles outside Tauri), so **the bypass is
desktop-only**; browser mode gets the cached read-only rendering and the bar, nothing more.

### 4.2 Loopback bypass

**Where the decision lives:** `reconcileFanout` (`controller.ts:2010`). Today it iterates
`state.machines` and dials every `online` row. It gains one rule before the loop:

```
if selectRelayOffline(state) and bound = selectBoundLocalMachineId(state):
  treat `bound` as online for the purpose of this loop, whatever the (seeded) roster says
skip every machine in `seededMachines` other than `bound`
```

The second line matters as much as the first. A seeded row is a report, not an offer (D6): it is
relay-unreachable by definition, and dialling it would spend a challenge/verify round trip per
backoff window and stamp a "cached" row with a dial failure it did not earn. The only dial made
while offline is the loopback one. When the registry answers again, `setMachines` clears
`seededMachines` and the loop dials the live roster as it does today.

and the pool gains the routing rule:

```ts
clientFactory: (machineId) =>
  machineId === loopbackMachineId()
    ? new WebSocketTransportClient(daemonUrl, { handshake: () => clientHello })
    : undefined   // fall through to the RelayTransportClient default
```

`clientFactory` currently returns `SessionTransport`; it is widened to `SessionTransport |
undefined` with `undefined` meaning "use the default" (one-line change in `multi-machine.ts:569`,
already `??`-shaped). `loopbackMachineId()` is a closure over store state so the factory reads
the *current* answer at dial time — the same machine id must dial via relay once the relay is
back.

**The hello.** The pool sends `client.hello`, `session.list`, `project.list` after
`connect()` resolves (`multi-machine.ts:197-203`). The loopback client also takes a `handshake`
so the hello is first on the wire (`packages/transport/src/client.ts:98-110`). The daemon
tolerates a repeated hello on one connection — **this is asserted by a test, not assumed** (§6);
if it does not, the pool learns to skip its hello for a client that declared one.

**Identity.** The hello carries the relay identity's `userId` and `displayName`, exactly as the
relay path does, so sessions spawned over loopback are attributed identically. The daemon
resolves the loopback connection to `owner`, which is the correct role for the person at the box.

**What the local machine gets back:** `session.list.result` and `project.list.result` from the
loopback client are attributed to `bound` by the pool's per-machine subscription
(`onMachineEvent`), so they merge into the same rows the relay path fills. `settleSessionList`
fires as usual and the row's `known` flips to `true`.

**When the bypass cannot happen** (no daemon, daemon not bound to this relay, daemon too old to
report bindings): the local row is seeded like every other, `known: false`, and the bar's
secondary line reads "This machine's daemon is not reachable" with the existing
`DaemonUnavailable` actions seam. Nothing is guessed.

### 4.3 Relay snapshot cache

**Module:** `store/relaySnapshot.ts`, a pure module over `ConfigStore` (`store/configStore.ts`):

```ts
export interface RelaySnapshot {
  version: 1;
  takenAt: number;                         // epoch ms of the last write
  machines: MachineInfo[];
  sessions: Record<string, SessionInfo[]>; // by machineId
  projects: Record<string, ProjectInfo[]>; // by machineId
  org?: OrgTree;
}
export interface RelaySnapshotStore {
  load(serverId): Promise<RelaySnapshot | undefined>;
  save(serverId, snapshot): Promise<void>;          // debounced by the caller
  loadTranscript(serverId, machineId, sessionId): Promise<CachedTranscript | undefined>;
  saveTranscript(serverId, machineId, sessionId, t: CachedTranscript): Promise<void>;
  prune(serverId, keep: Array<[machineId, sessionId]>): Promise<void>;
  clear(serverId): Promise<void>;
}
```

**Documents** (names are one or two `[A-Za-z0-9._-]` segments; `serverId` is sanitised through
the same rule, ids are cuids):

- `snapshots/<serverId>` — the `RelaySnapshot` above. Written debounced (~2 s trailing) by a
  store subscription in the controller whenever the active relay context's `machines`,
  `sessions`, `projects` or `org` change **while `relayReachability` is `online`**. Never written
  while offline (it would overwrite a good snapshot with the seed).

  **`machineAccess` is deliberately not cached.** It is what the relay says about *this viewer* —
  a permission — and a cached permission is the one field in this snapshot whose staleness could
  enable something rather than merely misdate it. `machineAccessStatus` stays `unasked` while
  offline, which is already the state every permission reader treats as "do not offer the control",
  and every relay-scoped control is disabled anyway (§4.4). See
  `2026-08-24-machine-permission-grid-design.md` for why that status exists.
- `transcripts/<serverId>.<machineId>.<sessionId>` — `CachedTranscript { takenAt; events }`,
  the normalised transcript slice the store holds for that session (`transcripts` map). Written
  debounced (~3 s after the last live event) for sessions **attached in this window**, capped at
  the last `TRANSCRIPT_CACHE_MAX_EVENTS` (2 000) events or `TRANSCRIPT_CACHE_MAX_BYTES` (1 MiB),
  whichever is hit first, oldest dropped. `prune` keeps the `SNAPSHOT_MAX_SESSIONS` (50) most
  recently written per relay; it runs after each snapshot save. Skipped entirely when
  `ConfigStore.external` is `false` (browser mode: 5 MiB `localStorage` quota).

**Seeding.** `switchContext` into a relay context calls `load(serverId)` **before** the dial and
applies it via one store action, `seedRelaySnapshot(contextId, snapshot)`, which:

1. does nothing if the context's `machines` map is non-empty (a live answer already landed);
2. writes `machines` with `online` **preserved as recorded** but every row flagged as seeded
   (a new `MachineInfo`-adjacent store field `seededMachines: Set<string>`, so the sidebar and
   `MachineNewChatButton` can tell "cached" from "the registry said offline");
3. writes `sessions`/`projects`/`org`, and `snapshotTakenAt`;
4. marks every seeded machine's `known` as `false` (via the existing `awaitingSessionList` /
   `listedMachines` mechanism — a seeded machine is one nobody has asked yet).

Opening a seeded session calls `loadTranscript` and places the result in the `transcripts` map
under a `cached: true` marker so `SessionPanel` can render it through `ReadOnlyTranscript`
without a live attach.

**Invalidation.** `removeServer` / sign-out call `clear(serverId)`. Corrupt or version-mismatched
documents are discarded on read (a `safeParse` on the Zod shapes the protocol already exports),
never repaired.

### 4.4 UI

**The bar.** One component, `components/RelayOfflineBar.tsx`, rendered in the
`WorkbenchProblems` slot (`AppShell.tsx:685`) under the key `RELAY_OFFLINE`, which **replaces**
the `MACHINE_LIST_UNAVAILABLE` entry rather than stacking with it — the two say the same thing
and the bar says it better. Contents: a wifi-off glyph, "Relay network disconnected —
`<relay host>`", "Showing machines and sessions as of `<relative time>`" (from
`snapshotTakenAt`, or "no cached snapshot" when there is none), and **Retry**, which calls the
registry's `refresh()` and the controller's redial. Shown iff `selectRelayOffline`. The local
context never renders it (D11).

**Machine rows** (`MachineSection.tsx`, `MachineRowMarks.tsx`): a seeded machine gets a
"cached" mark in the marks slot with `title="as of <date>"` and files under OFFLINE (it is
`known: false`). The bypassed local machine is `known: true`, files under ONLINE, keeps
`ThisMachineBadge`, and is the only row whose New Chat works. Machine rename/manage menu items
are disabled with the shared tooltip.

**Opening a cached remote session** (`SessionPanel.tsx`): `composerReason` gains one rung,
`relay-offline`, placed **above** `occupied` and `no-state` (the relay being down is the more
complete explanation), returned when `selectRelayOffline` and the session's machine is not the
bypassed local one. It renders:

- the transcript via `ReadOnlyTranscript` from the `cached` entry, or — when there is none — a
  centred notice "No cached conversation for this session";
- in place of the composer, a banner: "Read-only — the relay network is disconnected. Showing
  the conversation as of `<time>`."; the model picker and the take-over overlay are not shown.

A session on the bypassed local machine takes none of this: it is a live session over a live
transport and the existing ladder applies.

**Relay-only controls, disabled in place** with one tooltip string, `relay.offlineTooltip`
("Unavailable while the relay network is disconnected"), gated on `selectRelayOffline`:
`MachineSharingToggle`, `machine/PermissionsSection`, `workspacePages/MembersPage` actions,
`workspace/InviteSection`, `ForkSessionDialog` trigger, archived-session open, `MachineRowMenu`
rename/manage, enrol-this-machine, `SignInDialog` entry from the rail, `RecoveryConfigPanel`
writes, and the draft panel's remote spawn targets (already un-pickable when offline; the
tooltip is added). `PresenceAvatars` is hidden — there is nobody to show.

**Unaffected:** folders, providers, MCP, plugins, filesystem, terminals and daemon controls on
the bypassed local machine. `LocalHomePage` and setup steps are local-context only and untouched.

**i18n:** every new string goes through `i18n/catalogs/en/*.ts` with the usual keys; the
scenario harness clicks by English label.

### 4.5 Transitions

Per relay context; every arrow is driven by the registry callback of §4.1.

| From → To | What happens |
|---|---|
| `unknown → online` (normal boot) | Nothing new. Seed (if applied) is replaced by the live roster on `setMachines`; snapshot writer starts. |
| `unknown → offline` (boot, relay down) | Bar appears. Seed stays. Reconciler dials the bound local id through loopback if bindings say so. |
| `online → offline` (mid-session) | **`setRelayReachability("offline")` is what marks the held roster a report** — it marks every machine seeded and stamps `snapshotTakenAt`, keeping the rows rather than clearing them. Deliberately *not* the engine's disconnect: the transport dropping and the relay being unreachable are independent axes, and marking on the former meant an ordinary reconnect (a relay restart, one machine's daemon restarting) marked every row cached while the relay was fine — after which nothing was ever dialled again, with a green relay and no bar to explain it. The engine's own teardown is unchanged otherwise. The scheduled redial builds a fresh pool whose reconciler dials the bound local id via loopback and nothing else (§4.2), then `markMachineReached` takes that one row back out of the seeded set so it keeps its liveness and its `+`. |
| `offline → online` | `setRelayReachability("online")` clears `seededMachines` immediately — not when the roster lands, because the reconciler runs on this very update and the gap between the two is exactly the window in which nothing would be dialled. `snapshotTakenAt` survives until `setMachines`, which is what tells the snapshot writer that what it holds still came from the cache. The reconciler then swaps in one pass: the loopback member is removed **before** the add loop, so the same pass re-dials it over the relay. **`removeMachineSessions` is not called for the swap**; the ids are identical and the next `session.list.result` reconciles. Bar disappears, controls re-enable, snapshot writer resumes. |
| `offline`, no bypass possible | The fresh pool has no member; every redial resolves instantly (`pool.connect()` is a no-op) and dials nothing, so `connection` reads `connected` with an empty pool — exactly as today. The bar, not the connection dot, is what tells the truth here, which is D1's point. |

The swap is the one place the pool's `removeMachine` + `addMachine` are used for the same id
back-to-back; `removeMachine` already clears the dial-failure record, so the redial is immediate.

### 4.6 Error handling

- **Snapshot read fails or is corrupt:** discard, log at debug, proceed with an empty seed; the
  bar says "no cached snapshot". Never block the dial on the read.
- **Snapshot write fails** (disk full — a known condition on this machine): swallow, log once
  per session, keep the in-memory state. A failed cache write must not surface as a product
  error.
- **Loopback dial fails:** recorded through the pool's existing `recordDialFailure`; the row
  shows the existing dial-failure treatment and the bar's secondary line names the daemon.
- **Bindings arrive after the reconciler ran:** the reconciler runs on every store update, and
  `daemonBindings` is store state, so the next tick dials.
- **Relay flaps:** the registry socket's own backoff bounds the rate; each `offline` re-stamps
  nothing (`relayOfflineSince` is set once) and each `online` runs the swap. The swap is
  idempotent because `removeMachine` on an absent id is a no-op.

---

## 5. Data flow (offline boot)

```
main.tsx bootConnect → switchContext(relay ctx)
  ├─ relaySnapshot.load(serverId) ──► seedRelaySnapshot (maps empty → applied, known:false)
  ├─ refreshOrgTree()  (fails; retried on its own schedule, org stays seeded)
  ├─ registry.start()  ──4 attempts──► throws ──► onReachability("offline")
  │                                                └─ setRelayReachability → bar visible
  └─ connectRelayFanoutActive → pool.connect() → reconcileFanout()
        └─ selectRelayOffline && bound ──► pool.addMachine(bound)
              └─ clientFactory(bound) → WebSocketTransportClient(daemonUrl, hello)
                    └─ session.list.result ──► settleSessionList(bound) → known:true, ONLINE
```

---

## 6. Testing

Every behaviour gets a test that **fails without the change** — break it, watch red, restore.

**Unit — `@cadre/client` (vitest):**
- `relaySnapshot.test.ts`: round-trip; version mismatch discarded; transcript cap by events and
  by bytes; prune keeps the 50 most recent; `saveTranscript` is a no-op when `!external`.
- `registry.test.ts` (extend): `onReachability` sequence for snapshot-ok, snapshot-exhausted,
  socket connect/disconnect/connect_error, using the existing `socketFactory`/`fetchImpl` seams.
- `context.test.ts` (extend): `selectRelayOffline` false for local context, false for
  `unknown`, true for `offline`; `selectBoundLocalMachineId` matches by `sameRelay`.
- `controller` fan-out tests (extend): offline + bound ⇒ `addMachine(bound)` with a loopback
  client and **no dial for any seeded remote row**; offline without bindings ⇒ no dial at all; `offline → online` ⇒ `removeMachine(bound)` then
  `addMachine(bound)` with a relay client, and `removeMachineSessions` **not** called;
  `online → offline` keeps the maps and marks them seeded; snapshot writer does not run while
  offline.
- `SessionPanel` composer tests (extend): `relay-offline` rung for a seeded remote session;
  absent for the bypassed local one; `ReadOnlyTranscript` rendered from a cached entry; "No
  cached conversation" when there is none.
- Gating: one table-driven test over the disabled surfaces asserting `disabled` + tooltip when
  `selectRelayOffline` (read the DOM property — the client suite has no jest-dom).

**Transport — `@cadre/transport` (vitest):**
- `multi-machine.test.ts` (extend): `clientFactory` returning `undefined` falls through to the
  default; a factory-supplied client with its own `handshake` — pin whether the pool's hello is
  suppressed or tolerated, by asserting the exact frames the fake socket saw.

**Daemon-backed (real `cadre` binary, `test-support/rust-daemon.ts`):**
- A relay context whose `relayUrl` is a closed port, a daemon whose bindings name that URL:
  `session.list` arrives from the loopback client within the timeout; a spawn succeeds; the
  session's `machineId` equals the bound id; a second `client.hello` on the same connection is
  not refused (or the pool suppresses it — whichever §4.2 settles on, asserted here).

**e2e — Playwright scenarios (`scenarios/registry.tsx`), `test.describe.serial` because both
share a persisted snapshot:**
- `relay-offline-cached`: bar visible with host and "as of"; remote row under OFFLINE with the
  cached mark; opening it shows `ReadOnlyTranscript` + the read-only banner; local row under
  ONLINE with a working New Chat; sharing toggle disabled with the tooltip; presence hidden.
- `relay-offline-recovers`: flip the scenario's fake relay to reachable — bar gone, cached marks
  gone, toggle enabled, local row still exactly one row.
- Screenshots of both via `pnpm --filter @cadre/client screenshots`, read before claiming they
  render.

**Full local surface before the PR:** `cd crates && cargo test --workspace --locked
--no-fail-fast`, `pnpm test`, `pnpm --filter @cadre/client test:e2e` — the change reaches the
GUI, so the e2e run is not skipped.

---

## 7. Files

| Area | Files |
|---|---|
| State | `store/context.ts` (type, selectors, projection), `store/store.ts` (`setRelayReachability`, `seedRelaySnapshot`, `seededMachines`, `snapshotTakenAt`, `daemonBindings`) |
| Controller | `store/controller.ts` (`reconcileFanout` rule, `clientFactory`, swap on recovery, keep-not-clear on drop, snapshot writer subscription, seed on `switchContext`) |
| Cache | `store/relaySnapshot.ts` (new) |
| Registry | `relay/registry.ts` (`onReachability`), `components/AppShell.tsx` (forward it; `RELAY_OFFLINE` problem key) |
| Transport | `packages/transport/src/multi-machine.ts` (`clientFactory` may return `undefined`) |
| UI | `components/RelayOfflineBar.tsx` (new), `components/MachineRowMarks.tsx`, `components/MachineNewChatButton.tsx`, `components/SessionPanel.tsx`, `components/ThisMachineBadge.tsx` (hook → selector), the disabled surfaces listed in §4.4, `i18n/catalogs/en/*.ts` |
| Tests | as §6; `scenarios/registry.tsx` + two new spec files |

---

## Appendix A — Known limits, accepted deliberately

Found by the independent review and **not** fixed in this change. Each is recorded rather than
dropped so the next person meets a decision instead of a surprise.

- **A byte-trimmed cached transcript leaves a hole the reconnect will not fill.** `saveTranscript`
  drops the oldest events, `seedTranscript` puts the survivors in the pane, and `resumeSeq` then
  returns the *highest* seq present — so the re-attach asks from the newest cached event and the
  trimmed prefix is never re-delivered. The pane keeps a gap at the top with nothing marking it.
  Bounded: it needs a conversation over 384 KiB *and* an outage *and* a reconnect. The fix is to
  record which transcripts came from the cache and drop them when the relay returns, so the attach
  starts clean.
- **`prune` re-lists the transcript directory after every snapshot write.** Once converged that is a
  `readdir` over IPC every two seconds for the life of an active session, for a keep-set that only
  changes when the session roster does. Pure overhead, no correctness cost.
- **`clear` and `prune` select a relay's documents by digest prefix without verifying the triple**,
  unlike `loadTranscript`. Two `serverId`s colliding in 32 bits means signing out of one relay
  deletes the other's cached transcripts. Cache-only, recoverable, and around one in four billion
  per pair.
- **The archive viewer, the recovery/security pages and the workspace dialog are not gated.** Each is
  a page whose job already includes rendering its own fetch failure; greying their contents would
  replace a specific message with a generic one. See `components/relayOffline.ts`.
- **`store/context.ts` holds a raw NUL byte** (in `collapseDuplicateIdentities`'s pin key), so git
  reports the whole file as binary and neither `git diff` nor ripgrep will show its contents. That
  predates this change, and it is why this branch's additions to that file had to be reviewed by
  reading the file rather than the diff. Fixing it is a **separate change**: the moment the file
  stops being binary git normalises its line endings, and the blob is CRLF while every sibling is
  LF — so the smallest possible fix is a 1,046-line whitespace commit, which does not belong in a
  feature PR. Replace the NUL with `|` (as `relaySnapshot.ts` now does) in a commit of its own.
- **`setRelayReachability("online")` un-marks every row before the roster confirms them.** Clearing
  is what guarantees dialling resumes, and the alternative — waiting for `setMachines` — reinstates
  "nothing dialled" whenever the roster fetch fails. The cost is a window of three HTTP round trips
  in which the reconciler may dial a machine a stale roster still calls online; those dials fail and
  the eviction pass cleans them up when the real roster lands. Accepted: bounded and
  self-correcting, against a failure mode that was unbounded.

## Appendix B — Why not the alternatives

- **Blocking "continue offline?" prompt on entry** — a dialog for a condition that may clear in
  seconds, and the user already chose the workspace. Rejected in favour of opening degraded.
- **Auto-fall back to the local context** — loses the workspace's projects and the remote
  history the user came to look at. Rejected.
- **Always dial this machine over loopback** — lower latency and offline for free, but changes
  identity stamping for shared sessions and every relay-workspace test's assumptions. Deferred
  (§3), not rejected.
- **A relay reachability probe of its own** (periodic `GET /health`) — a second opinion beside
  the registry socket, with the two able to disagree. The registry already has the socket.
- **Cache in `localStorage`** — the config-storage policy puts GUI state under `~/.cadre/gui`
  via `ConfigStore`; a browser tab falls back to `localStorage` through the same seam, and there
  the transcript family is skipped for quota (D7).

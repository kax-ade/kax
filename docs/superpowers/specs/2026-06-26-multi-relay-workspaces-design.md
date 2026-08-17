# Multi-Relay Workspaces — Design Spec

**Date:** 2026-06-26
**Status:** Implemented (W1–W4 landed on `main`, 2026-06-26). All four phases built via Codex with two-stage review; client 224 unit + 13 e2e, relay 147, daemon 160, cli 64 tests green. One documented deferral — see §9 (per-checkout mirror routing).
**Scope:** Make the desktop client multi-relay with a Slack-style workspace rail; ship the same client as a relay-served web build (incl. live sessions); and generalize the daemon to hold multiple relay/workspace bindings. Built on top of the already-implemented user-system + org model (`Workspace > WorkspaceProject > ProjectCheckout`, accounts, devices, RBAC, auth keys, device-auth, `GET /org`).
**Components touched:** `desktop` (`@cadre/client`), `relay` (`cadre-relay` static serving), `cadred` (`daemon`), `cli`, `protocol`, `transport`.

---

## 1. Decisions (locked during brainstorming)

| # | Decision |
|---|----------|
| D1 | **Rail icon = a relay Workspace** (the built `Workspace` account container). Plus one special **"Local"** rail entry for the no-relay direct-daemon mode. The legacy client-local "workspace grouping" dropdown is retired (already migrated into relay workspaces by commit `c09f715`). |
| D2 | **Flexible daemon binding.** A daemon holds a *list* of bindings; each binding = one enrollment into one `(relay, workspace)` with its own machine keypair. Supported topologies: one daemon ↔ many relays, many daemons ↔ one relay, one ↔ one. This **amends the user-system spec's "a machine binds to *a* workspace"** to "a daemon holds N bindings." |
| D3 | **Client state shape = `RelayContext` per relay (Approach A).** A `RelayContext` encapsulates everything per-relay (identity/device-key, org tree, transport pool, connection, per-context session/presence slices). The store holds a pool of contexts keyed by `contextId` (`relayUrl` or `"local"`). Today's single-relay machinery becomes the inner unit, near-unchanged. |
| D4 | **Rail visual = grouped by relay, labeled.** Workspace icons are grouped under a small relay label; the active workspace is highlighted; `Local` pinned at top, `+` to add/join, account menu at bottom. |
| D5 | **One codebase, two build targets.** `@cadre/client` stays a single React+TS app; environment differences sit behind a `Platform` interface with `tauri` and `web` implementations; Vite builds two targets selected at **build time** (alias + flags) so Tauri-only code is tree-shaken from the web bundle. The relay serves the `web` target. Live sessions work in both (relay transport + WebRTC + E2E crypto are already browser-safe). |
| D6 | **"Local" context is desktop-only.** A browser served from a remote relay origin cannot reach `ws://127.0.0.1`, so the no-relay Local daemon context exists only in the Tauri target. |
| D7 | **One active scope at a time** (Slack-like): `active = { contextId, workspaceId? }`. Switching is a rail click. |
| D8 | **Secret keys stay in `localStorage`** (today's posture), now one device keypair per relay. OS-keychain via Tauri is a tracked future, out of scope here. |
| D9 | ~~**v1 liveness = active-context-live (single engine).**~~ **Superseded 2026-08-17 — see D9a.** The client drives one engine/transport at a time; switching a rail icon reconnects the engine to that context (multi-machine fan-out within it). Other pinned workspaces are icons but not live until selected. The store is per-context (per-context slices + origin-context event routing), so **simultaneous all-relay liveness** (one engine per context, background presence/session updates everywhere) is a forward-compatible follow-on — recorded in §9, not built in v1. Discovered during W1: the controller drives a single `engine`. |
| D9a | **Liveness = every account live at once** (supersedes D9, 2026-08-17, per issue #203 and #194). One human present as several online identities is the **intended feature**, not a bug. Two halves, because "live" is two different connections: **machine uplinks** stay up for every binding whichever account is in focus (the principle `--machine-only` enrolment already encodes), and **user presence is the client's** — `AddOnline` fires only when a *user*-principal socket attaches (`services/api/internal/relay/server.go:463-464`), the daemon attaching as a machine principal and never announcing a human. So N online identities means the client holds N user sockets, where today it mounts exactly one for the active account (`packages/client/src/components/AppShell.tsx:67,291`). Switching therefore becomes **focus, not connect**. One consequence is left deliberately unspecial-cased: a human may hold several viewer slots in one workspace, since viewers are keyed `(sessionId, userId)` — the relay cannot tell that two `userId`s are the same human and must not be taught to, which is the point of separate accounts, so the turn belongs to the identity that took it. |

---

## 2. Current state (what this builds on)

Built and on `main` (HEAD `54fe4c2`):

- **Relay org model** (`packages/relay/prisma/schema.prisma`): `Workspace` → `WorkspaceProject` → `ProjectCheckout` (a checkout = `{ projectId, machineId, path, daemonProjectId? }`), `WorkspaceMember`/`WorkspaceProjectMember` (roles `owner|admin|member|viewer`), `WorkspaceInvite`, `AuthKey`, `Device`, `EmailVerification`, `RefreshToken`, `DeviceAuthRequest`.
- **Relay REST** (`packages/relay/src/app.ts`): `GET /org` (full tree), workspace/project/checkout/member CRUD, `*/invites`, `*/auth-keys`, `POST /enroll/machine` (auth-key bind), device-auth start/poll/approve.
- **Protocol** (`packages/protocol/src/relay.ts`): `OrgTree`/`OrgWorkspaceNode`/`OrgProjectNode`/`OrgCheckoutInfo`, `WorkspaceRole`, `AuthKey*`, `WorkspaceInvite*`, `DeviceAuth*`, `EnrollMachineWithKeyRequest`, `OrgEvent` (live).
- **Client** (`packages/client/src`): org-aware `WorkspaceSidebar` with a workspace **dropdown** (not a rail); **single-relay** — `relayUser` and `org` are scalar in `store/store.ts`; `relay/org.ts` wraps the org REST; legacy local groupings auto-migrated to relay workspaces on first connect.
- **Daemon** (`packages/daemon/src`): one `RelayForwarder` per `(relayUrl, machine)`; org-agnostic; checkout context rides in spawn args / `encryptedMeta`. Mirror discovery scans per-vendor source roots (`~/.claude/projects`, `~/.codex/sessions`).

**Not built (this spec):** anything multi-relay in the client; the web build target / relay static serving; multi-binding in the daemon.

---

## 3. W1 — Client multi-relay core

### 3.1 `RelayContext` (the per-relay unit)

```ts
type ContextId = string; // relayUrl, or the literal "local"

interface RelayContext {
  contextId: ContextId;
  kind: "relay" | "local";
  // relay-only identity (one device keypair per relay):
  identity?: {
    userId: string; publicKey: string; secretKey: string;
    displayName: string; accessToken: string; refreshToken: string;
    relayOnly?: boolean;
  };
  org?: OrgTree;                 // undefined for local
  connection: ConnectionState;
  connectionError?: string;
  transport?: MultiMachineTransport | DirectDaemonTransport;
  // per-context slices (today's globals, namespaced into the context):
  sessions: Map<string, SessionSummary>;
  machines: Map<string, MachineInfo>;
  presence: Map<string, PresenceViewer[]>;
  turns:    Map<string, { holder: Viewer | null; expiresAt: string | null }>;
  transcripts: Map<string, SessionEventMsg[]>;
}
```

### 3.2 Store shape (replaces the scalars)

```ts
interface SessionState {
  contexts: Map<ContextId, RelayContext>;
  active: { contextId: ContextId; workspaceId?: string };   // workspaceId undefined ⇒ local
  // persisted (localStorage):
  relayAccounts: PersistedRelayAccount[];   // saved logins, reconnected on launch
  pinnedWorkspaces: { relayUrl: string; workspaceId: string }[]; // rail items
  daemonUrl: string;                        // the Local context target (desktop)
  // ...themes/fonts/keybindings/dockLayout as today
}

interface PersistedRelayAccount {
  relayUrl: string; userId: string; publicKey: string; secretKey: string;
  displayName: string; refreshToken: string; relayOnly?: boolean;
}
```

- `relayUser` (scalar) and the legacy `workspaces`/`org` scalars are **removed**; a one-time `migratePersisted()` wraps an existing `relayUser` into `relayAccounts[0]` and pins its active workspace.
- Selectors: `useActiveContext()`, `useActiveWorkspaceNode()`, `useActiveSlice(name)` read from `contexts.get(active.contextId)`. Existing components switch from global slices to active-context slices.

### 3.3 Lifecycle

- **Launch:** for each `relayAccounts[]`, build a `RelayContext`, authenticate (refresh→access token), `GET /org`, start its transport pool; if `daemonUrl` is set and target is Tauri, build the `local` context. Set `active` to the last-active scope (persisted) or the first available.
- **Per-context registry/transport:** `AppShell`'s single `createRelayRegistry` effect becomes **one effect per relay context** (iterate `contexts`). Each context reuses today's `createRelayRegistry` + `MultiMachineTransport` unchanged, scoped to its own identity/maps.
- **Add/remove context:** adding pins (W2) build a new context lazily; removing the last pin for a relay tears down its context + transport.

### 3.4 Reuse & isolation

`createRelayRegistry`, `MultiMachineTransport`, and the controller's relay-connect path move *into* a context essentially unchanged — the multi-relay layer is a pool of today's single-relay client. Cross-relay state cannot leak because each context owns its maps.

---

## 4. W2 — Workspace rail + switch UX

### 4.1 The rail (leftmost column, ~60px)

Top→bottom: **Local** icon (desktop only, D6) → for each relay (grouped, with a small relay label, D4) its **pinned workspace icons** (initials, active highlighted with a left bar) → **`+`** (add/join) → spacer → **account menu** (`@`).

- Clicking a workspace icon sets `active = { contextId: relayUrl, workspaceId }`.
- Clicking **Local** sets `active = { contextId: "local" }`.
- The sidebar body to the right renders the **active workspace's org subtree** — today's `OrgWorkspaceContents` refactored from "read the single `org` + dropdown" to "render a given `OrgWorkspaceNode`". The dropdown selector is removed (the rail replaces it).

### 4.2 Add / join flow (`+`)

A dialog with three entry points:

1. **Add a relay / pick a connected one** → choose an already-connected relay, or enter a new relay URL and **log in** (password or device-flow; reuses the built auth). On success a `PersistedRelayAccount` is saved and a context built.
2. **Pin workspaces** → after a relay is connected, fetch its workspaces (`GET /org`) and **multi-select** which to pin to the rail (your point 4). You can be a member of many but pin a few.
3. **Create / join** → "create workspace" (`POST /workspaces`) and "join via invite code" (`POST /invites/workspace/consume`); newly created/joined workspaces auto-pin.

### 4.3 Account menu (`@`)

Per-relay identity management: list connected relays + the account on each, sign out of a relay (drops the account + contexts), and a link to open that relay's web dashboard.

---

## 5. W3 — Shared codebase, dual build target, relay serving

### 5.1 Platform abstraction (the only divergent surface)

```ts
interface Platform {
  storage: KeyValueStore;             // settings + device keys
  pickDirectory(): Promise<string | null>;  // native dialog | manual-entry modal
  openExternal(url: string): void;
  hasLocalDaemon: boolean;            // true on tauri, false on web (D6)
  window?: WindowControls;            // custom titlebar on tauri, none on web
}
```

- `src/platform/types.ts` (interface), `platform.tauri.ts`, `platform.web.ts`, `index.ts` (re-exports the active impl). Provided via a `PlatformProvider` React context; components call `usePlatform()`.
- Replace direct Tauri API imports in components with `platform.*`. The directory picker in `AddCheckoutDialog` becomes `platform.pickDirectory()` (native dialog on desktop, manual text entry on web).

### 5.2 Build targets

- Vite mode selects the platform alias + a `CADRE_TARGET` define (`tauri` | `web`).
- `CADRE_TARGET=tauri` → the webview bundle consumed by the Tauri shell (today's build).
- `CADRE_TARGET=web` → `dist-web/`, a static SPA. Tauri-only modules are aliased to `platform.web.ts` and tree-shaken out.
- Scripts: `pnpm --filter @cadre/client build` (tauri, unchanged) and `build:web`.

### 5.3 Relay serving

- The relay serves the `web` bundle at `/` via `@fastify/static` with SPA fallback, alongside existing REST/socket routes. A relay build step builds (or copies a prebuilt) `@cadre/client` web target into a served directory; path configurable via env (`WEB_DIST_DIR`), and serving is skipped if absent (API-only deploys still work).
- Dev: the Vite dev server serves the web target and proxies `/` API + socket calls to the running relay.
- Result: opening the relay URL in a browser yields the full client (login → rail → live sessions); the desktop is the same app in a Tauri shell. The browser build registers a `web` device key (generated client-side, stored via `platform.storage`) so it participates in the E2E data path.

---

## 6. W4 — Flexible daemon binding

### 6.1 Bindings

```ts
interface DaemonBinding {
  bindingId: string;        // stable local id
  relayUrl: string;
  machineId: string;        // relay-assigned at enroll
  publicKey: string; secretKey: string;   // this binding's machine keypair
  workspaceId: string;
}
```

- Persisted in the daemon's config/state as `bindings: DaemonBinding[]`.
- `cadre login --key <authKey>` enrolls via `POST /enroll/machine` (workspace-scoped auth key) and **appends** a binding. Repeatable → many bindings (different relays, or different workspaces on one relay with distinct machine identities).
- Ops: `cadre bindings` (list), `cadre logout --relay <url> [--workspace <id>]` (remove a binding).

### 6.2 One engine, N forwarders

- `cadred` constructs one `SessionManager` (engine) and **one `RelayForwarder` per binding**, each carrying that binding's identity. A forwarder advertises only the sessions owned by its binding.
- Each `Session` is tagged with its owning `bindingId`. App-managed sessions: the spawn arrives over a specific binding's forwarder ⇒ tagged to it (spawn args already carry `checkoutId`/`orgProjectId`); streamed/advertised only on that uplink.

### 6.3 Per-checkout mirror scoping (double-mirror fix)

- Mirror discovery stops blindly scanning all vendor roots. Each binding fetches its workspace's `ProjectCheckout` rows for *this* machine (relay stores `machineId` + `path`) and mirrors only human-started sessions whose `cwd` falls under one of *its* checkout paths.
- Each human session is mirrored once, on the right binding. A `cwd` under no checkout ⇒ not mirrored over any relay (still visible in the desktop **Local** context).
- Overlapping checkout paths across bindings ⇒ deterministic first-match + a logged warning (operator misconfiguration).

### 6.4 Many daemons / one machine

Unchanged mechanically — each process is independent with its own binding(s)/keypair(s) ⇒ separate machine records. Per-checkout scoping is what lets two daemons coexist without double-mirroring (disjoint paths); the same path under two daemons is documented operator error.

### 6.5 Backward compatibility

A single-binding daemon behaves exactly like today. Migration wraps the existing single enrollment into a one-element `bindings` list.

---

## 7. Protocol & cross-cutting

- **Protocol:** no new relay models needed (org model already exists). Add client/daemon-internal types (`RelayContext`, `DaemonBinding`) — these are not wire types. If the daemon needs to report a session's owning workspace/binding to the relay for richer rosters, add an optional `workspaceId` to `RegistrySession` (deferred unless a roster needs it; checkout context already rides `encryptedMeta`).
- **Security posture:** one device keypair per relay (matches `Device`); relay only ever sees its own device key. Web build generates a `web`-kind device key client-side. Secret keys in `localStorage`/`platform.storage` (D8). No change to the E2E/3R trust model.
- **Capabilities/presence:** advertised per binding/forwarder (unchanged mechanics, per relay).

---

## 8. Phasing (each phase = its own implementation plan)

Order respects dependencies; each phase is independently shippable.

- **W1 — Client multi-relay core** (`desktop`): `RelayContext` + store pool + persisted accounts/pins + per-context lifecycle + migration. Sidebar keeps working against the *active* context (dropdown still acceptable interim). Tests: store pool, migration, multi-context lifecycle.
- **W2 — Workspace rail + switch UX** (`desktop`): the rail component (grouped-by-relay, Local, `+`, account menu), switching, add/join/pin flow, `OrgWorkspaceContents` refactor to a workspace node. Tests + GUI screenshots/e2e (per the GUI dev framework).
- **W3 — Shared codebase / dual build + relay serving** (`desktop` + `relay`): `Platform` interface + tauri/web impls, Vite `web` target, relay `@fastify/static` serving + `WEB_DIST_DIR`, web device-key bootstrap. Tests: platform shim unit tests, a web-target build in CI, relay static-serve test.
- **W4 — Flexible daemon binding** (`daemon` + `cli` + `protocol?`): `bindings[]` config, one-engine/N-forwarders, per-binding session tagging, per-checkout mirror scoping, `cadre login --key` append / `cadre bindings` / `cadre logout`. Tests: multi-binding forwarder fan-out, mirror-scoping (no double-mirror), single-binding backward-compat.

Dependencies: W2 depends on W1. W3 depends on W1 (and is nicer after W2 but not blocked). W4 is independent of W1–W3 (daemon side) and can proceed in parallel.

Per CLAUDE.md, each phase's coding tasks are dispatched to **Codex** (`gpt-5.5`, `danger-full-access`, `never` approval, `cwd` = repo root) and given the two-stage Claude review before being marked complete. Conventional Commits; scopes `desktop`/`relay`/`daemon`/`cli`/`protocol`/`transport`; no AI co-author trailers.

---

## 9. Out of scope

- OS-keychain secret storage (Tauri) — tracked future (D8).
- In-browser mobile/PWA packaging beyond the plain web build.
- Daemon↔daemon links (still deferred per DESIGN §11).
- Cross-relay machine sharing (machine `Share`s stay within a relay/workspace).
- Single-socket multiplexing across machines (Phase 6 scaling item; `MultiMachineTransport` keeps one socket per machine).
- A relay "admin sees every workspace" view — the web dashboard shows the **logged-in user's** workspaces (membership), matching the desktop rail.
- ~~**Simultaneous all-relay liveness** (D9)~~ — **no longer deferred: adopted as D9a on 2026-08-17.** v1 kept one live engine (active context) and recorded the fan-out as a follow-on; multi-account (#203, #194) requires it, because a human holding several accounts must be online as all of them at once. The per-context store from W1 supports it without rework, as recorded here — the change is one registry per account in `AppShell` rather than one for `selectActiveRelayAccount`.
- **Per-checkout mirror routing** (W4) — v1 tags human-started mirrors to the daemon's *primary* binding (first), which prevents double-mirroring across bindings. True path-based per-binding routing (a mirror surfacing on the relay whose checkout owns its cwd) needs the daemon to learn its checkout paths from the relay, which requires a new **machine-scoped checkouts endpoint** (the daemon authenticates as a machine, not a user, so it cannot call the user-scoped `GET /org`). Deferred as that endpoint + per-binding scoped discovery.

---

## 10. Implementation handoff — repo orientation

> Follow CLAUDE.md: **plan with Claude, implement with Codex** (`mcp__codex__codex`, `model: gpt-5.5`, `sandbox: danger-full-access`, `approval-policy: never`, `cwd` = repo root; Claude does the two-stage review). Conventional Commits; no AI co-author trailers. View/test GUI changes via the GUI dev framework (`pnpm --filter @cadre/client screenshots` / `test:e2e`, scenarios in `src/scenarios/registry.tsx`).

**Key files**
- Client store/controller: `packages/client/src/store/store.ts`, `store/controller.ts` (scalars → context pool; migration lives here today at the legacy-migration block).
- Relay org wrapper: `packages/client/src/relay/org.ts`; registry: `packages/client/src/relay/registry.ts`; transport pool: `@cadre/transport` `MultiMachineTransport`.
- Shell + sidebar: `packages/client/src/components/AppShell.tsx` (per-context registry effects), `WorkspaceSidebar.tsx` (`OrgWorkspaceContents` refactor + the new rail; also holds the `AddCheckout` dialog whose directory picker becomes `platform.pickDirectory`), `SpawnFlow.tsx` (checkout context).
- Platform/build: add `packages/client/src/platform/*`; Vite config (`packages/client/vite.config.ts`) gains the `web` mode; new `build:web` script.
- Relay serving: `packages/relay/src/app.ts` / `server.ts` (`@fastify/static`, `WEB_DIST_DIR`); add `@fastify/static` dep.
- Daemon: `packages/daemon/src/forwarder.ts` (per-binding forwarder), the daemon entry that builds the engine + uplink, mirror discovery module; `packages/cli` (`login`/`bindings`/`logout`).
- Protocol: `packages/protocol/src/relay.ts` (optional `RegistrySession.workspaceId` if a roster needs it).

**Commands** (pnpm workspace, from repo root)
- Client tests: `pnpm --filter @cadre/client test`; e2e: `pnpm --filter @cadre/client test:e2e`; screenshots: `pnpm --filter @cadre/client screenshots`.
- Relay tests: `pnpm --filter cadre-relay test`; daemon: `pnpm --filter cadred test`; cli: `pnpm --filter cadre test`.
- Typecheck/build per package via the package's `typecheck`/`build` scripts.

# CADRE User System — Design Spec

**Date:** 2026-06-25
**Status:** Approved for implementation — phases **U1–U6**. (U1–U4: accounts, workspaces/projects, 4-layer RBAC, auth-key + device login. U5–U6 folded in 2026-06-25: the general path picker and desktop workspace/project/checkout management — decisions D7–D9, the `ProjectCheckout` model in §3, design §8A/§8B.) **This spec is self-contained**: §9 gives the build sequence + per-phase loop, §11 the repo orientation, §12 the open questions. A new session should be able to execute it end-to-end with only CLAUDE.md + DESIGN.md alongside.
**Scope:** Production user/account system in `cadre-relay`: email/password register + login, email verification (configurable), Workspaces/Projects, 4-layer RBAC, auth-key daemon binding, browser device-auth flow, and login surfaces for CLI + desktop GUI. **Extension:** a daemon-backed filesystem **path picker** (`fs.listDir`/`fs.roots`) for local and remote machines, a **`ProjectCheckout`** (project↔machine↔path) model, the relay-routing fix that makes VCS/`fs` commands work over the relay, and the **desktop GUI** surfaces for managing workspaces, projects, checkouts, and sessions.
**Location:** `packages/relay` (per DESIGN.md §4.6 — "user management + connection handling stay together in the relay"). `cadre-api` remains reserved for product features (task boards), not this.

---

## 1. Decisions (locked during brainstorming)

| # | Decision |
|---|----------|
| D1 | **Auth model:** email + password is the human credential; the client generates an ed25519 keypair whose public key stays the E2E anchor. The relay never sees the private key or the password plaintext. Passwords hashed with **argon2id**. |
| D2 | **Hierarchy:** `Workspace > Project > Session`. Machines bind to a **workspace**. Membership lives at the workspace level. |
| D3 | **Onboarding:** open self-service signup. **Email verification is configurable** (`REQUIRE_EMAIL_VERIFICATION`, default `false`). When off, accounts are active immediately; when on, login is blocked until verified. New users get a personal workspace; joining another workspace is invite-based. |
| D4 | **Daemon/CLI login:** `cadre login` (interactive) uses a browser device-authorization flow (RFC 8628 style); `cadre login --key <auth-key>` (headless) binds via a workspace-scoped auth key. The daemon always ends holding its own ed25519 keypair + a workspace binding; subsequent auth uses the existing challenge/response. |
| D5 | **ACL:** 4-layer RBAC — workspace → project → machine → session — resolved **most-specific-wins**. |
| D6 | **Structure:** build in the relay as bounded modules (Approach A). Defer the `@cadre/auth` extraction until a second service needs it (YAGNI). |
| D7 | **Path picker (ext):** one daemon-backed picker serves both local and remote machines via new `fs.listDir`/`fs.roots` daemon commands — no Tauri-only path. The relay forwarder is fixed to route `project.*`/`worktree.*`/`fs.*` through the composite host so they work over the relay (today they are silently dropped — a latent bug). See §8A. |
| D8 | **Project location (ext):** a `ProjectCheckout {projectId, machineId, path, daemonProjectId}` supplies the project↔machine↔path link the base model omits, created via "Add checkout" using the picker. The same machine may be checked out more than once (two clones); a session runs within a checkout. A checkout is a *location*, not an ACL layer. See §8B. |
| D9 | **Desktop org UX (ext):** the GUI gains workspace / project / checkout / session management (shadcn `Dialog`), replacing the legacy machine+path "Add project" form. The org tree is relay-synced across the user's devices. See §8B. |

---

## 2. Identity model: per-device keypairs

Today `User.publicKey` is a single column and *is* the identity. With password login across multiple surfaces (CLI, desktop, web) and "client generates the keypair," one key per user no longer holds. We introduce a **Device** model:

- A **User** is the account (email/password).
- A **Device** is one client install holding one ed25519 keypair. A user has many devices.
- **E2E KeyGrants target devices, not users.** When a granter shares a scope key to a user, it boxes one `KeyGrant` per *active, non-revoked* device public key of that user. Revoking a device revokes its grants.
- The relay stores only public keys. Private keys never leave the device.
- A bare web-auth page that only authorizes a CLI does **not** need a device key; only clients that view session content register one.

The machine/daemon keypair is unchanged — a `Machine` is effectively a device of kind `daemon` but kept as its own model (it already has workspace binding, sessions, presence).

---

## 3. Data model (Prisma)

### Changed models

```prisma
model User {
  id              String    @id @default(cuid())
  email           String    @unique
  passwordHash    String
  displayName     String
  isAdmin         Boolean   @default(false)
  emailVerifiedAt DateTime?
  createdAt       DateTime  @default(now())
  devices         Device[]
  memberships     WorkspaceMember[]
  // publicKey column removed — moved to Device
}

model Machine {
  id          String    @id @default(cuid())
  publicKey   String    @unique
  name        String
  workspaceId String                       // NEW: machine binds to a workspace
  ownerUserId String                       // retained: binder/creator
  createdAt   DateTime  @default(now())
  lastSeenAt  DateTime  @default(now())
  sessions    Session[]
  @@index([workspaceId])
}

model Session {
  id            String   @id
  machineId     String
  projectId     String?                    // NEW: session runs under a project (nullable for human-started)
  checkoutId    String?                    // NEW (ext §8B): the specific ProjectCheckout / cwd this session runs in
  class         String
  status        String
  encryptedMeta String
  updatedAt     DateTime
  @@index([machineId])
  @@index([projectId])
}

model KeyGrant {
  machineId        String
  scope            String
  sessionId        String @default("")
  granteeUserId    String
  granteeDeviceId  String @default("")     // NEW: grants target a device key
  boxedKey         String
  nonce            String
  senderPublicKey  String
  @@id([machineId, scope, sessionId, granteeUserId, granteeDeviceId])
  @@index([machineId, granteeUserId])
}
```

### New models

```prisma
model Device {
  id         String   @id @default(cuid())
  userId     String
  user       User     @relation(fields: [userId], references: [id])
  publicKey  String   @unique
  kind       String   // "cli" | "desktop" | "web"
  name       String
  createdAt  DateTime @default(now())
  lastSeenAt DateTime @default(now())
  revokedAt  DateTime?
  @@index([userId])
}

model Workspace {
  id        String            @id @default(cuid())
  name      String
  createdAt DateTime          @default(now())
  members   WorkspaceMember[]
  projects  Project[]
}

model WorkspaceMember {
  workspaceId String
  userId      String
  role        String   // "owner" | "admin" | "member" | "viewer"
  createdAt   DateTime @default(now())
  @@id([workspaceId, userId])
  @@index([userId])
}

model Project {
  id          String   @id @default(cuid())
  workspaceId String
  name        String
  createdAt   DateTime @default(now())
  @@index([workspaceId])
}

model ProjectCheckout {          // ext §8B: where a project physically lives on a machine
  id              String   @id @default(cuid())
  projectId       String
  machineId       String
  path            String              // normalized (daemon-detected) checkout path, for display
  daemonProjectId String?             // daemon-side ProjectInfo.projectId, set after project.add resolves
  createdAt       DateTime @default(now())
  @@index([projectId])
  @@index([machineId])
}

model ProjectMember {           // per-project role override (layer 2)
  projectId String
  userId    String
  role      String
  @@id([projectId, userId])
}

model Share {                   // per-machine role override (layer 3) — retained
  machineId String
  userId    String
  role      String   // "collaborator" | "observer"
  createdAt DateTime @default(now())
  @@id([machineId, userId])
  @@index([machineId])
}

model AuthKey {
  id              String    @id @default(cuid())
  tokenHash       String    @unique   // store only a hash of the key
  workspaceId     String
  createdByUserId String
  role            String              // role machines join as (default "collaborator")
  name            String
  maxUses         Int       @default(1)   // 1 = single-use; >1 or 0 = reusable (0 = unlimited)
  uses            Int       @default(0)
  expiresAt       DateTime
  revokedAt       DateTime?
  createdAt       DateTime  @default(now())
  @@index([workspaceId])
}

model EmailVerification {
  tokenHash  String   @id
  userId     String
  expiresAt  DateTime
  consumedAt DateTime?
}

model RefreshToken {
  tokenHash String   @id
  userId    String
  deviceId  String?
  expiresAt DateTime
  revokedAt DateTime?
  createdAt DateTime @default(now())
  @@index([userId])
}

model DeviceAuthRequest {       // RFC 8628-style browser device flow
  id              String   @id @default(cuid())
  deviceCodeHash  String   @unique
  userCode        String   @unique
  status          String   // "pending" | "approved" | "denied" | "consumed"
  deviceKind      String
  devicePublicKey String?
  userId          String?
  expiresAt       DateTime
  createdAt       DateTime @default(now())
}
```

### Invite (re-scoped)

`Invite` becomes a **workspace join** invite: `{ code, workspaceId, role, createdByUserId, expiresAt, usedByUserId? }`. The `kind = "machine"` path is retired in favor of `AuthKey`. The `kind = "user"` admin-invite path is retired in favor of open signup (D3), but the model is kept for workspace invites.

---

## 4. Auth flows

### Register / verify / login (password)
- `POST /auth/register { email, password, displayName }` → validate, argon2id hash, create `User` + a personal `Workspace` + `WorkspaceMember(owner)`. If `REQUIRE_EMAIL_VERIFICATION`, create `EmailVerification` and send the email; else set `emailVerifiedAt = now`.
- `GET /auth/verify?token=…` (web page) → consume token, set `emailVerifiedAt`.
- `POST /auth/login { email, password }` → verify hash; if verification required and unverified → 403; else issue **access JWT** (short TTL, reuses `RelayAuth.issueToken`, `kind:"user"`) + **refresh token** (random, stored hashed in `RefreshToken`).
- `POST /auth/refresh { refreshToken }` → rotate, issue new access token.
- `POST /auth/logout` → revoke refresh token.
- `POST /auth/devices { publicKey, kind, name }` (bearer) → register/return a `Device` for the authenticated user.

### Browser device flow (`cadre login`, GUI login)
- Client: `POST /auth/device/start { deviceKind, devicePublicKey? }` → `{ deviceCode, userCode, verificationUrl, interval, expiresAt }`. Client opens `verificationUrl` (user code prefilled) and polls.
- Browser: user logs in (or is already), sees the user code, approves → binds `devicePublicKey` as a `Device`, sets request `approved` + `userId`.
- Client: `POST /auth/device/poll { deviceCode }` → `authorization_pending` until approved, then `{ token, refreshToken, userId, deviceId }`; marks request `consumed`.

### Auth-key daemon bind (`cadre login --key`)
- Daemon generates its ed25519 keypair → `POST /enroll/machine { authKey, publicKey, name }` → validate (`!revoked`, `now < expiresAt`, `uses < maxUses || maxUses == 0`); create `Machine` in the key's `workspaceId`; increment `uses`; return `{ machineId, workspaceId, role }`. Daemon persists keypair; future auth uses the existing challenge/response unchanged.

---

## 5. ACL resolution

`effectiveRole(userId, { workspaceId, projectId?, machineId?, sessionId? }): Role | null`

Walk most-specific → least-specific and take the **first explicit grant**:
1. **Session** grant (existing per-session role map on the daemon).
2. **Machine** `Share`.
3. **Project** `ProjectMember`.
4. **Workspace** `WorkspaceMember`.

If no layer grants anything → `null` (denied). A more-specific layer with no grant for that user falls through to the parent (it refines, it doesn't deny).

Role → enforcement mapping:
- `viewer` / `observer` → read-only (blocked on `session.input`, `permission.decision`, `session.takeover`).
- `member` / `collaborator` → read-write.
- `admin` / `owner` → read-write + manage (shares, invites, projects, auth keys).

Enforcement points (unchanged mechanics, new resolver feeding them):
- **Relay** socket room-join (`session.join`, `machine.join`) — `live.ts`.
- **Daemon** write-gates — `packages/daemon/src/manager.ts` `effectiveRole()`, fed machine-level defaults via the forwarder (`setDefaultRole`).

---

## 6. Web auth surface

Minimal **Vite + React** bundle at `packages/relay/web`, built to static assets and served by Fastify (`@fastify/static`). Pages: `/login`, `/register`, `/verify`, `/device` (authorize). Relay stays the identity provider — no separate service. Styling minimal; reuse `@cadre/protocol` request/response types directly.

---

## 7. Email transport

Pluggable `EmailTransport` interface. Implementations:
- **console** (dev/self-host default) — logs the verification link.
- **smtp** (prod) — nodemailer via env (`SMTP_URL`/host/port/user/pass, `EMAIL_FROM`).
Selected by env; absent config + `REQUIRE_EMAIL_VERIFICATION=false` means email is never sent.

---

## 8. Migration (existing data)

A Prisma migration + data backfill:
1. For each existing `User`, move `publicKey` → a `Device(kind:"desktop")`; set a placeholder `email` (`<id>@local.invalid`) and a random unusable `passwordHash` (force reset), `emailVerifiedAt = now`. Add `email` as required *after* backfill.
2. Create one default `Workspace` per existing machine owner; add the owner as `WorkspaceMember(owner)`; set each `Machine.workspaceId` accordingly.
3. Existing `Share` rows carry over as the machine layer.
4. Existing `KeyGrant` rows get `granteeDeviceId = ""` (treated as "all devices" legacy) until re-published.

Self-host operators with throwaway data may instead reset the DB; the migration is for continuity.

---

## 8A. Filesystem path picker & remote command routing (folded in)

**Why:** the base model says a session runs on a machine under a project but never says *where*
on disk. Selecting that path — on the local machine or a remote one — needs a filesystem
browser. The daemon protocol has none today; and, separately, the relay forwarder drops the VCS
commands that remote project management already needs.

**Daemon protocol (`@cadre/protocol`)** — reuse the `RequestId` primitive:
- Commands: `fs.listDir { machineId, path, requestId }`, `fs.roots { machineId, requestId }`.
- Results: `fs.listDir.result { requestId, machineId, path, parent: string|null,
  entries:{name,path,isDir}[], truncated?, error? }`;
  `fs.roots.result { requestId, machineId, home, roots:{name,path}[], separator, error? }`.
- `ProjectAddCmd` and `ProjectLifecycle(change:"added")` gain an **optional** `requestId` so a
  client can correlate a `project.add` it issued with the resulting `ProjectInfo` (needed to
  record `ProjectCheckout.daemonProjectId`). Optional ⇒ backward compatible.

**Daemon `FsManager`** (`packages/daemon/src/fs/fs-manager.ts`, mirrors `ProjectManager`,
replies via `ctx.reply`): `readdir(withFileTypes)`, symlinked-dir resolution via `stat`,
dirs-first sort, absolute `path` per entry, `parent = dirname | null` at a root, ~2000-entry cap
(`truncated` + `log`), `ENOENT`/`EACCES`/`ENOTDIR` → `error` (never throws across the boundary).
`fs.roots`: `os.homedir()`, `path.sep`, Windows drives probed via `fs.access`, POSIX
`[{name:"/",path:"/"}]`. I/O deps injectable for deterministic tests.

**Relay-routing fix (`packages/cli`)** — *also a latent-bug fix.* Today `compositeHost` routes
`project.*`/`worktree.*` to `ProjectManager` on the **local WebSocket** path, but the
`RelayForwarder` is handed the bare `SessionManager.handle` (`daemon.ts:99`), which has no such
cases — so over the relay those commands are **silently dropped** (adding/listing a project on a
*remote* machine no-ops). Fix: pass the composite host's `handle` **and merged `onEvent`** to the
forwarder, and extend the composite to also route `fs.*` to `FsManager`. Then `project.*`,
`worktree.*`, and `fs.*` all work over the relay.

**Transport (`@cadre/transport`)**: `MultiMachineTransport.send` routes `fs.listDir`/`fs.roots`
to `clients.get(machineId)` (like `project.add`); results return via the existing `forward()`,
correlated by `machineId` + `requestId`.

**Client (`@cadre/client`)**: a controller correlator (`Map<requestId,…>`, ~10 s timeout,
reject-on-disconnect) exposing `browseRoots(machineId)`, `browseDir(machineId, path)`, and
`addDaemonProject(machineId, path)` (sends `project.add` with a `requestId`, resolves the matching
`project.lifecycle`). A reusable **`PathPicker`** component built on the shadcn `Dialog` (as
`ShareDialog`/`SpawnFlow` now are): props `{ machineId, select:"directory"|"file"|"both",
initialPath?, onSelect, onCancel }`; clickable breadcrumb, drive/roots selector, dirs navigable,
files greyed in directory mode, dotfile toggle, inline errors. Daemon-backed for **both** the
local daemon and remote machines (one code path).

## 8B. Project checkouts & desktop org management (folded in)

**Model:** `ProjectCheckout` (§3) records that project *P* is checked out at `path` on machine *M*
(`daemonProjectId` = the daemon-side `ProjectInfo`). Both ends live in the **same workspace** (the
project's workspace; the machine's `workspaceId`). It adds **no** ACL layer — a session's access
still resolves session → machine → project → workspace (§5).

**Relay API (extends §4 / U2 REST):**
- `GET /org` → the caller's workspace → project → checkout tree.
- `POST /projects/:id/checkouts { machineId, path, daemonProjectId }` — caller is a workspace
  member with ≥ `member` role and has access to `machineId`.
- `DELETE /checkouts/:id` — also issues `project.remove` to the daemon to avoid orphan daemon-side
  registrations (see open question).
- Mutations emit an `org` event to the `user:{userId}` room (Redis-adapter aware) so the user's
  other devices refetch. Client REST wrapper in `packages/client/src/relay/org.ts` (analog to
  `relay/shares.ts`, bearer via `relayAuthenticate`).

**Desktop GUI (`packages/client`):** replace `AddProjectRow` (the legacy machine+path form) with:
- Workspace `<Select>` + **New workspace** (present) and **New project** (name only, under the
  active workspace).
- Per project: **Add checkout** → dialog with a machine `<Select>` (workspace machines) +
  **Browse…** opening `PathPicker(machineId, "directory")` → `controller.addDaemonProject` →
  `POST /projects/:id/checkouts`.
- Render each checkout (machine badge + path) → its worktrees/sessions, joined from daemon
  `WorktreeInfo`/`SessionSummary` by `(machineId, daemonProjectId)`; reuse the existing
  `ProjectBlock` rendering per checkout.
- A user-level **Ungrouped** bucket for sessions matching no checkout (and `projectId`-less
  human-started sessions).
- Spawn (existing `SpawnFlow`) targets a checkout's `daemonProjectId`; the new session records
  `machineId` + `projectId` (+ `checkoutId`).
- **Migration:** on first relay connect, convert any legacy client-local `workspaces`
  (localStorage `projectRefs`) into relay workspaces/projects/checkouts, then clear the local
  copy. Complements the server-data backfill in §8.

The org tree is **relay-synced** (consistent across the user's devices), replacing the
client-local `workspaces` map in the store.

## 9. Phasing (each phase = its own implementation plan)

- **U1 — Accounts core:** User/Device models + migration scaffold, register/login/verify, argon2id, access+refresh tokens, `EmailTransport` (console+smtp), `REQUIRE_EMAIL_VERIFICATION` toggle, `/auth/devices`. Tests.
- **U2 — Workspaces/Projects + 4-layer ACL:** Workspace/WorkspaceMember/Project/ProjectMember models, `machine.workspaceId` / `session.projectId`, workspace-scoped Invite, `effectiveRole` resolver, REST CRUD, relay + daemon enforcement wired to the resolver, the §8 migration. Tests.
- **U3 — Auth keys + daemon bind:** AuthKey CRUD (create/list/revoke), enroll-via-key, `cadre login --key`, daemon persists binding, retire machine invites. Tests.
- **U4 — Device flow + web UI + login surfaces:** DeviceAuthRequest model, device start/poll/approve endpoints, the `packages/relay/web` pages, `cadre login` browser flow, desktop GUI login screen (+ screenshots via the GUI dev framework). Tests.
- **U5 — Path picker + remote command routing (ext §8A; no auth dependency, can land early/in parallel):** `fs.listDir`/`fs.roots` protocol + `FsManager` + the relay-routing fix + `MultiMachineTransport` `fs.*` routing + the `PathPicker` component + the controller correlator + the optional `project.add`/`project.lifecycle` `requestId`. Tests + a GUI scenario (fake-FS responder) for screenshots/Playwright.
- **U6 — Project checkouts + desktop org management (ext §8B; depends on U2 + U5):** `ProjectCheckout` model (extends the U2 schema) + relay `GET /org` & checkout CRUD + `org` live push + client `relay/org.ts` + an org store slice + the sidebar redesign (New project / Add checkout / Ungrouped) + spawn-within-checkout + the localStorage→relay migration. Tests + GUI scenarios.

Per CLAUDE.md, each phase's coding tasks are dispatched to **Codex** (`gpt-5.5`, `danger-full-access`, `never` approval, cwd = repo root; continue threads with `mcp__codex__codex-reply`) and given the two-stage Claude review before being marked complete. Fall back to Claude implementer subagents only if the codex MCP errors persistently, and note the fallback. Commits follow Conventional Commits, scope `relay`/`daemon`/`cli`/`desktop`/`protocol`, no AI co-author trailers.

**Recommended sequence.** Build **U5 first** — it has no auth dependency, unblocks all GUI work, and fixes a live relay-routing bug (§8A) — then **U1 → U2 → U3 → U4**, then **U6** (needs U2 + U5). Confirm at planning time.

**Per-phase execution loop.** For each phase: (1) run `superpowers:writing-plans` against that phase's spec sections to produce a bite-sized task plan; (2) `superpowers:using-git-worktrees` for an isolated workspace, then `superpowers:executing-plans` to run it, dispatching each coding task to Codex (above); (3) for GUI phases (U4, U6) **see it render before claiming it works** — `pnpm --filter @cadre/client screenshots` (read the PNGs) and `pnpm --filter @cadre/client test:e2e` (scenarios in `packages/client/src/scenarios/registry.tsx`; see `docs/gui-dev-framework.md`); (4) typecheck + tests, two-stage Claude review (spec-compliance, then code-quality), commit, next phase. **Never write code before the plan is approved.**

**Autonomous (full-auto) mode.** When running unattended (no human in the loop): replace every "wait for plan approval" / "confirm with the user" gate with a Claude **self-review against this spec** — review the generated plan against the relevant spec sections, accept it if faithful, then proceed; keep the two-stage code review of every Codex diff. Use the **§12 defaults** for all decisions. **Gate each commit on `pnpm -r typecheck` + the phase's tests passing** (and GUI phases additionally on a clean `test:e2e`), not on human sign-off. Loop phase → phase in the recommended order until all six are implemented and the full suite is green. Re-read this spec + `git log` to resume after any context reset. **Halt and write a status report only on a true external blocker** — the Codex MCP unreachable, no `DATABASE_URL` for Prisma migrations, or a missing secret/credential — never to ask a preference.

## 10. Out of scope (this spec)
- Append-only audit log (DESIGN.md §10) — separate effort.
- OS-account isolation for collaborators (DESIGN.md §10).
- Cross-workspace machine sharing (machine Shares stay within-workspace for now).
- OAuth/SSO providers — the device flow + password covers v1; OIDC is a later add.
- `@cadre/auth` extraction — deferred until `cadre-api` lands.
- **(ext)** Per-session / ungrouped-session **sharing** (granular grants) — future; sessions stay shared at the machine layer.
- **(ext)** **Re-binding a session to a different daemon/checkout** — future.
- **(ext)** Native OS file dialog; file-content preview; mkdir/rename/delete in the picker; large-directory pagination UI; drag-to-reorder workspaces/projects; cross-workspace checkouts.

---

## 11. Implementation handoff — repo orientation

> For the session that implements this (possibly on another machine). The repo's `CLAUDE.md` travels with the checkout: follow its **"Plan with Claude, implement with Codex"** workflow (dispatch coding tasks to `mcp__codex__codex`, `model: gpt-5.5`, `sandbox: danger-full-access`, `approval-policy: never`, `cwd` = repo root; Claude does the two-stage review) and its Conventional-Commits rules (scopes `relay`/`daemon`/`cli`/`desktop`/`protocol`; no AI co-author trailers). Start by running the **`superpowers:writing-plans`** skill against this spec to produce the bite-sized per-phase task plans before touching code.

### 11.1 The two-store rule (most important)
The relay has **two `RelayStore` implementations that must stay in lockstep**:
- `packages/relay/src/store.ts` — the `RelayStore` interface + `InMemoryRelayStore` (used by most tests).
- `packages/relay/src/store-prisma.ts` — the Prisma-backed implementation.
- `packages/relay/src/store.test.ts` — runs the **same suite against both**.

Every new store method (users-by-email, devices, workspaces, members, projects, auth keys, email-verifications, refresh-tokens, device-auth-requests) must be added to the interface **and both implementations**, with `store.test.ts` cases that pass against both. Row types (`UserRow`, `MachineRow`, `ShareRow`, …) live at the top of `store.ts`; add `DeviceRow`, `WorkspaceRow`, `WorkspaceMemberRow`, `ProjectRow`, `ProjectMemberRow`, `AuthKeyRow`, etc. alongside.

### 11.2 Key files to follow (existing patterns)
- `packages/relay/src/auth.ts` — `RelayAuth`: JWT issue/verify via **jose** (HS256), challenge/response. Password access tokens reuse `issueToken({kind:"user", id})`. Keep the machine challenge/response path intact.
- `packages/relay/src/app.ts` — Fastify REST. `readBearerPrincipal()` is the auth guard; uniform-401 deny pattern; zod `safeParse` on every body. New auth/workspace/project/authkey routes go here (or split into `app.auth.ts` / `app.workspaces.ts` route plugins if it grows — current file is ~290 lines).
- `packages/relay/src/live.ts` — socket.io room-join authorization (`session.join`/`machine.join`) and the `senderUserId` stamping. The new `effectiveRole` resolver feeds these gates.
- `packages/relay/src/server.ts` — process entry; reads env, builds deps (`AppDeps`), constructs the Prisma store. New env vars are read here and threaded through `AppDeps`.
- `packages/relay/prisma/schema.prisma` — edit per §3, then `pnpm --filter cadre-relay prisma:generate` and create a migration (`pnpm --filter cadre-relay exec prisma migrate dev --name user-system`). The §8 backfill is a data migration step.
- Daemon enforcement (U2): `packages/daemon/src/manager.ts` (`effectiveRole()` + write-gates on `session.input`/`permission.decision`/`session.takeover`) and `packages/daemon/src/forwarder.ts` (`setDefaultRole`). CLI login (U3/U4): `packages/cli`. Desktop login (U4): `packages/client` — view/test via the GUI dev framework (`pnpm --filter @cadre/client screenshots` / `test:e2e`, scenarios in `src/scenarios/registry.tsx`).

### 11.3 Protocol additions (`@cadre/protocol`)
Request/response **zod schemas live in `packages/protocol/src/relay.ts`** (e.g. `EnrollUserRequest`, `ShareCreateRequest`, `IceServersResponse`); the `Role` enum is in `packages/protocol/src/primitives.ts`. Add and export new schemas there, then import into the relay:
`RegisterRequest`, `LoginRequest`, `LoginResponse` (token + refreshToken), `RefreshRequest`, `DeviceRegisterRequest`, `DeviceAuthStartRequest`/`Response`, `DeviceAuthPollRequest`/`Response`, `EnrollMachineWithKeyRequest`, `AuthKeyCreateRequest`/`Response`, `WorkspaceCreateRequest`, `ProjectCreateRequest`, `WorkspaceInviteRequest`, plus a `WorkspaceRole` enum (`owner|admin|member|viewer`). Reuse `@cadre/crypto` (`packages/crypto`) for key/sig helpers (`verifySignature`, `b64`); add password hashing there or in a relay-local `password.ts` module — **do not** hash in route handlers.

### 11.4 New dependencies (declare in `packages/relay/package.json`)
- **argon2id:** prefer `@node-rs/argon2` (prebuilt native bindings, no node-gyp). Wrap in `password.ts` (`hashPassword`/`verifyPassword`). Fallback `argon2` if native install is problematic on the target OS.
- **SMTP (U1):** `nodemailer` (+ `@types/nodemailer`). Behind the `EmailTransport` interface; the `console` transport needs no dep.
- **Web surface (U4):** `@fastify/static` to serve the built bundle; `vite` + `react`/`react-dom` as devDeps for `packages/relay/web` (or a sibling `packages/relay-web` if you prefer to keep the relay's tsconfig clean — decide at U4 planning time).
- JWT already covered by **jose**; random tokens via `node:crypto` `randomBytes` (see `crypto.ts` `generateInviteCode`).

### 11.5 Env vars (read in `server.ts`)
- Existing: `DATABASE_URL`, JWT secret, ICE/TURN (`STUN_URL`, `TURN_*`), `BOOTSTRAP_ADMIN_PUBLIC_KEY`.
- New: `REQUIRE_EMAIL_VERIFICATION` (default `false`), `ACCESS_TOKEN_TTL` (default `3600`), `REFRESH_TOKEN_TTL` (default e.g. `2592000`), `EMAIL_TRANSPORT` (`console`|`smtp`, default `console`), `SMTP_URL` (or host/port/user/pass), `EMAIL_FROM`, `WEB_BASE_URL` (for verification + device-authorize links).

### 11.6 Commands (pnpm workspace, run from repo root)
- Test (excludes `*.live.test.ts`): `pnpm --filter cadre-relay test`
- Typecheck: `pnpm --filter cadre-relay typecheck`
- Build: `pnpm --filter cadre-relay build`
- Prisma client: `pnpm --filter cadre-relay prisma:generate`
- Migration (dev): `pnpm --filter cadre-relay exec prisma migrate dev --name <name>`
- Test framework is **vitest**; mirror the existing `*.test.ts` style (describe/it, in-memory store, `buildApp(deps)` + `app.inject(...)` for REST).

### 11.7 Suggested per-phase commit grouping
U1 → scope `relay` (+ `protocol` for schemas); U2 → `relay` + `daemon` (+ `protocol`); U3 → `relay` + `cli` (+ `protocol`); U4 → `relay` + `desktop` + `cli`. Keep each bite-sized task its own commit per CLAUDE.md.

### 11.8 Extension (U5/U6) orientation
- **Protocol:** add `fs.listDir`/`fs.roots` + their results and the optional `project.add` /
  `project.lifecycle` `requestId` in `packages/protocol/src` (`commands.ts` / `events.ts`, or a
  new `fs.ts`); export from the package index. `RequestId` already exists in `primitives.ts`.
- **Daemon:** `packages/daemon/src/fs/fs-manager.ts` (+ test); export in `index.ts`.
- **CLI:** `packages/cli/src/daemon.ts` — route `fs.*` in `compositeHost` **and** hand the
  composite `handle` + merged `onEvent` to the `RelayForwarder` (the relay-routing fix);
  `host.ts` constructs the `FsManager`. Add a regression test proving `project.add` **and**
  `fs.listDir` reach their managers over the relay-forwarder path.
- **Transport:** `packages/transport/src/multi-machine.ts` — `fs.*` routing (+ test).
- **Relay (U6):** `ProjectCheckout` model + migration; `getOrgTree` / checkout store methods in
  **both** stores (the §11.1 two-store rule, with `store.test.ts` cases for both); `GET /org` +
  checkout routes in `app.ts`; `org` push in `live.ts`; new request/response schemas in
  `packages/protocol/src/relay.ts`.
- **Client (U5/U6):** `components/PathPicker.tsx` (shadcn `Dialog`); controller
  `browseDir`/`browseRoots`/`addDaemonProject` + correlator; `relay/org.ts`; an org store slice
  replacing the localStorage `workspaces` map; the `WorkspaceSidebar` redesign (New project /
  Add checkout / Ungrouped, spawn-within-checkout). View/test via the GUI dev framework
  (`pnpm --filter @cadre/client screenshots` / `test:e2e`, scenarios in
  `src/scenarios/registry.tsx`).

---

## 12. Decisions for autonomous execution (defaults — a human in the loop may override)
These were open questions; for unattended/full-auto runs apply these defaults and proceed without asking:
- **Delete-checkout (U6):** deleting a `ProjectCheckout` **also** issues a daemon `project.remove` (no orphan daemon-side registrations).
- **Email verification (U1):** `REQUIRE_EMAIL_VERIFICATION=false`, `EMAIL_TRANSPORT=console` (no SMTP assumed); the console transport logs the verification link.
- **`"local"` machineId (U5/U6):** `"local"` means the direct-connect local daemon; under relay-fanout it is simply not offered. No special handling.
- **Spawn UX (U6):** `SpawnFlow` lists existing checkouts **and** offers a "browse new path…" action that auto-creates a checkout, then spawns.

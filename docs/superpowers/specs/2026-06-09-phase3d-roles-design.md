# Phase 3d — Roles (owner / collaborator / observer) design

> Status: Design · Date: 2026-06-09 · Implements DESIGN.md §7 (Multi-Human, "Roles") and
> begins §10 AuthZ. Builds on 3a identity/presence. Enforcement is an advisory coordination
> guardrail until relay auth (Phase 0/6) makes identity trustworthy.

## Summary

3d adds per-session roles so collaboration has structure: an **owner** (the human who spawned
the session) who can grant roles, **collaborators** (the default — send + approve), and
**observers** (read-only). The daemon enforces roles best-effort: an observer's write/approve
commands are rejected (replied to the requester, not broadcast); everyone else behaves exactly
as today. Roles are surfaced by stamping an effective `role` on each presence viewer entry.

Because `userId` is self-asserted (clients pick their own id; there is no authentication until
the relay, DESIGN §10 / Phase 6), this enforcement is a **coordination guardrail, not a
security boundary** — it prevents accidents and structures the UI, but a malicious client could
still assert any identity. Real authorization arrives with relay auth. This mirrors 3b's
explicit "advisory" framing.

## Relationship to other phases

This spec **assumes 3a is built** (it is, as of 2026-06-09) and depends on:

- `ReplyContext.identity` / the module-level `identityOf(ctx): Viewer` helper.
- The `SessionManager` connection registry and `emitPresence(sessionId)`.
- The `Viewer { userId, name }` type and the `Presence` event.
- `handle(command, ctx)` dispatching with `ctx`.

It is **independent of 3b (turn-lock) and 3c (approval audit)** — neither is merged yet. 3d
enforces on `session.input`, `permission.decision`, and `session.takeover`, which exist today.
When 3c lands, its attributed decision path is naturally gated by the same role check (an
observer cannot decide); when 3b lands, `turn.acquire` would gate to non-observers — both are
noted as future touch-ups, not part of this spec.

## Locked decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| Enforcement posture | **Advisory guardrail now** | Real authZ needs trustworthy identity (relay, Phase 6). The daemon rejects observers' write/approve commands and surfaces roles, but this is coordination, not security. Consistent with 3b. |
| Grant scope | **Per-session, in-memory** | Matches presence (per-session) and session lifecycle; grants live and die with the session. Per-machine roles need a machine registry + persistence that arrive with the relay. See [[2026-06-09-phase3-multihuman-overview]]. |
| Default role | **Collaborator** | Preserves today's "every participant is equal" behavior (send + approve); the owner demotes specific users to observer. Observer-by-default would mute every new participant and is risky when grants are spoofable pre-auth. |
| Ownership | **Spawner is owner** (and the taker-over after `session.takeover`) | The human who created the session controls it. Human-started mirrors have no owner until taken over. |
| Role surfacing | **Embed an effective `role` on presence viewer entries** | Presence is already per-session and re-emitted on change, so the UI gets "Alice — owner" with no parallel event. The authoritative grant map stays in the daemon. Plain `Viewer` is unchanged for `user_message`/attribution. |
| Granting | **Owner-only `role.grant { sessionId, userId, role }`** (promote/demote, incl. co-owner) | A single command sets any user's role. Only the session owner may issue it. |
| Takeover by observer | **Rejected** | `session.takeover` creates a new writable session; it is a write action and is gated to non-observers. |

## Roles

| Role | Send (`session.input`) | Approve (`permission.decision`) | Takeover | Grant roles |
| --- | --- | --- | --- | --- |
| owner | ✓ | ✓ | ✓ | ✓ |
| collaborator (default) | ✓ | ✓ | ✓ | ✗ |
| observer | ✗ | ✗ | ✗ | ✗ |

Read/subscribe commands (`client.hello`, `session.attach`, `session.detach`, `session.list`)
are never gated. `session.spawn` is not gated by any existing session's roles (it creates a new
session and makes the caller its owner).

## Architecture

```
session.spawn (ctx.identity = Alice) ──▶ SessionManager: create session, roles[sessionId] = { Alice: owner }
session.input / permission.decision / session.takeover (ctx.identity = X)
        │
        ▼
   effectiveRole(sessionId, X) ∈ {owner, collaborator}?  ── no ─▶ ctx.reply(error "observer is read-only")
        │ yes
        ▼
   (existing behavior: send / respondPermission / takeover)

role.grant { sessionId, userId, role } (ctx.identity = Y)
        │
        ▼
   Y is owner of sessionId?  ── no ─▶ ctx.reply(error "only the owner may grant roles")
        │ yes
        ▼
   roles[sessionId].set(userId, role) ; emitPresence(sessionId)  ──▶ presence viewers now carry the new role
```

The daemon is the authority. Transport is unchanged. Grant state is per-session, in memory,
dropped when the session stops.

## Component design

### Protocol (`@cadre/protocol`)

- `primitives.ts` (or `events.ts`): `Role = z.enum(["owner", "collaborator", "observer"])`.
- `commands.ts`: `RoleGrant = { type: "role.grant", sessionId, userId, role: Role }`; add to the
  `ClientCommand` union.
- `events.ts`: `PresenceViewer = Viewer.extend({ role: Role })`; `Presence.viewers` becomes
  `z.array(PresenceViewer)`. (`Viewer` itself is unchanged.)
- Schema tests: `Role` parses; `role.grant` parses + is accepted by `ClientCommand`; a presence
  event with role-bearing viewers parses + is accepted by `DaemonEvent`.

### Transport (`@cadre/transport`)

**No changes.** `role.grant` rides `host.handle(command, ctx)`; presence broadcasts via the
existing fan-out.

### Daemon (`cadred`, `SessionManager`)

- Grant state: `private readonly roles = new Map<string, Map<string, Role>>()` (sessionId →
  userId → role). The inner map only stores explicit grants; absence means the default.
- `effectiveRole(sessionId, userId): Role` — returns the explicit grant or `"collaborator"`.
- `canWrite(role)` = `role !== "observer"`.
- **Owner recording:** when a session is created for a caller (spawn, and takeover's new
  session), set `roles[sessionId].set(identityOf(ctx).userId, "owner")`. `spawn` and the
  `decision`/`input`/`takeover` handlers must therefore receive `ctx` (spawn does not today).
- **Enforcement** in `input`, `decision`, `takeover`: after the existing guards, compute
  `effectiveRole(sessionId, identityOf(ctx).userId)`; if it is `observer`, `ctx.reply(...)` an
  error `session.event` (`kind: "error"`, message e.g. "observer role is read-only") and return.
  The reply goes to the requester only (not `emitError`, which broadcasts).
- **Granting:** `roleGrant(command, ctx)` — if the caller is not the session owner, reply an
  error and return; otherwise `roles[sessionId].set(command.userId, command.role)` and
  `emitPresence(command.sessionId)`.
- **Presence:** `emitPresence` builds `PresenceViewer[]` by stamping `effectiveRole(sessionId,
  viewer.userId)` onto each de-duplicated viewer.
- **Cleanup:** `roles.delete(sessionId)` in `stop(sessionId)`.

### Client (`@cadre/client`)

- **Store:** the `presence` map value widens from `Viewer[]` to `PresenceViewer[]` (carrying
  `role`). The `presence` `applyEvent` case is otherwise unchanged. Add a derived selector for
  "my effective role in session S" (find my `userId` among the viewers; default `collaborator`).
- **Controller:** `grantRole(sessionId, userId, role)` → `send({ type: "role.grant", … })`.
- **Presence bar (`SessionPanel`):** render each viewer's role (e.g. "Alice ★", "Bob 👁"). If
  *my* role is `owner`, each other viewer gets a small control to set their role
  (collaborator/observer, and promote to owner). If *my* role is `observer`, disable the
  composer and approve buttons (mirrors the daemon guardrail; the daemon still enforces).

### CLI (`cadre`)

- Render my role and role changes from presence in status output. If a write is rejected (the
  daemon replies an "observer role is read-only" error), surface it to stderr. No new flag (the
  CLI is a participant; default collaborator).

## Data flow (happy path)

1. Alice runs `cadre spawn` / clicks spawn → `session.spawn` with `ctx.identity = Alice`. Daemon
   creates the session and records `roles[s] = { Alice: owner }`.
2. Bob attaches → presence emits `[{ Alice, owner }, { Bob, collaborator }]`. Bob can send +
   approve (default collaborator).
3. Alice (owner) sets Bob to observer → `role.grant { s, Bob, observer }`. Daemon updates the map
   and re-emits presence `[{ Alice, owner }, { Bob, observer }]`. Bob's client disables his
   composer.
4. Bob nonetheless sends `session.input` → daemon computes Bob = observer → replies an error to
   Bob only; nothing is forwarded to the agent and no broadcast occurs.
5. Alice promotes Bob back to collaborator → presence updates; Bob can send again.

## Testing strategy

- **Protocol:** `Role` parses; `role.grant` parses + in `ClientCommand`; presence with
  `PresenceViewer` entries parses + in `DaemonEvent`.
- **Daemon:** the spawner is recorded as owner (presence shows owner); a default (un-granted)
  user is a collaborator and may send/approve; an observer's `session.input`,
  `permission.decision`, and `session.takeover` are each rejected with an error **to the
  requester only** (assert no broadcast error and no agent forward); only the owner may
  `role.grant` (a non-owner grant is rejected); a successful grant re-emits presence with the new
  role; grant state is cleared on `stop`.
- **Client:** the presence bar renders roles; an observer's composer/approve UI is disabled; an
  owner sees role controls.
- **End-to-end (two clients, one in-process daemon):** Alice spawns (owner); Bob defaults to
  collaborator and sends successfully; Alice demotes Bob to observer → Bob's send is rejected and
  both clients see Bob as observer in presence; Alice promotes Bob back → Bob can send again.

## Out of scope (future)

- **Real authorization / authentication** (relay, Phase 6): until then roles are advisory.
- **Per-machine roles** and **persistent grants** (need the machine registry + relay).
- **Owner auto-transfer** when the owner disconnects (ownership stays with the userId; reconnect
  resumes it).
- **Fine-grained resource×action grids** (Chorus-AIDLC style) — the three-role model is enough
  for v1.
- **Gating 3b `turn.acquire` and 3c's attributed decisions** by role — both fall out of the same
  `effectiveRole` check when those phases land; noted, not built here.

## Open questions

- Should an owner be able to demote themselves / can a session end up with **no owner** (e.g.
  owner sets self to observer)? Interim: allow it (the daemon does not prevent it); a session with
  no owner simply has no one who can grant. Revisit with relay auth.
- For **human-started mirrors** (no owner), should the first taker-over silently become owner
  (yes, per the takeover rule) and should pre-takeover collaborators be able to take over? Yes —
  takeover is gated only against observers, and mirrors start with everyone as collaborator.

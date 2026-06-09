# Phase 3 — Multi-Human: subsystem decomposition

> Status: Decomposition · Date: 2026-06-09 · Implements DESIGN.md §7 (Multi-Human
> Collaboration) and builds out the `presence` / `turn.*` schemas designed-but-unbuilt in §8.

Phase 3 ("Multi-human") is several independent subsystems. This doc records the
decomposition and build order; each subsystem gets its own spec → plan → implementation
cycle (like the three Phase 2 plans). It is a planning record, not an implementation spec.

## Current state (from exploration, 2026-06-09)

- **Protocol:** `presence` and `turn.acquire`/`turn.release` are **unbuilt** (designed only in
  DESIGN.md §8). `SessionInput`/`PermissionDecision`/`SessionTakeover` already carry `userId`;
  `SessionSummary` has no viewer/presence fields; no emitted event carries an originating
  `userId` or approver identity.
- **Transport:** the server broadcasts every daemon event to **all** connected sockets and
  has **no per-connection identity** (no socket→user map); `ReplyContext` carries only a
  `reply` channel, not a caller identity.
- **Daemon:** `session.input` receives `userId` but **drops it** before forwarding text to the
  agent; events are emitted unattributed; permission decisions are first-response-wins with no
  record of who approved.
- **Client:** self-assigns a random `userId` (`gui-xxxxxx`, persisted to localStorage); single
  connection; **no presence/attribution UI**.
- **CLI:** passes a caller-supplied `userId` on input/decision.

Net: the code is single-user-correct. Phase 3 adds multi-human layers on top; no rework of
existing attribution is required, only additions.

## Locked design decisions (cross-cutting)

| Decision | Choice | Rationale |
| --- | --- | --- |
| Authentication | **No new auth in Phase 3** | Real authN/authZ belongs to the relay (Phase 0) and hardening (Phase 6). Phase 3 keeps the self-assigned `userId` and adds a user-settable display name. |
| Concurrency model | **Shared queue, daemon-ordered** (default) | The daemon is already the single source of truth and serializes input; turn-lock is an *optional* addition (3b), per DESIGN §7 and the §13 open question. |
| Identity transport | **`client.hello { userId, name }` on connect** | The server needs a socket→identity map for presence and attribution; a lightweight hello avoids an auth handshake. |
| Roles | **Deferred to 3d** | Until then every participant is an equal collaborator (send + approve), exactly as today. |

## Subsystems

### 3a — Identity + presence + attribution *(build first; foundation)*

> Spec: [phase3a-identity-presence-attribution-design](./2026-06-09-phase3a-identity-presence-attribution-design.md).

The bedrock multi-human capability: know who is connected, who is viewing each session, and
who said what.

- **Identity:** client sends `client.hello { userId, name }` on connect; the transport maps
  each socket → identity and exposes it to the daemon (extend `ReplyContext` with the caller's
  identity, or a connection registry).
- **Presence:** the daemon tracks, per session, the set of currently-attached users (tied to
  `session.attach` and socket disconnect) and broadcasts a new `presence { sessionId, viewers[] }`
  event on change. Client renders viewer avatars.
- **Attribution:** the daemon stamps the sender on injected user messages — emitting an ordered
  `user_message` event (new event kind) carrying `{ userId, name, text }` to all viewers before
  forwarding the text to the agent. Client renders sender badges in the transcript.
- **Protocol surface:** `client.hello` command; `presence` event; `user_message` event kind (or
  an attributed wrapper); `SessionSummary` unchanged.
- **Out of scope here:** turn-lock (3b), approval routing/audit (3c), roles (3d).

### 3b — Turn-lock (optional concurrency)

A soft "holding the keyboard" token layered over the shared queue, to avoid two humans typing
competing instructions mid-turn.

- **Protocol:** `turn.acquire` / `turn.release` commands (designed in §8); a turn-holder field
  in presence or a dedicated `turn { sessionId, holder, expiresAt }` event.
- **Behavior:** advisory soft-lock with auto-release on timeout; daemon is authority. Sends are
  still accepted from non-holders (shared queue) unless a stricter policy is chosen — to be
  settled in 3b's brainstorm with the §13 "needs user testing with real pairs" caveat.

### 3c — Multi-viewer approval routing + audit

Make permission prompts a first-class multi-human surface.

- Route `permission_request` to viewers (today it broadcasts to all); any authorized human may
  decide; the decision broadcasts with the **approver's identity**; record who approved
  (audit trail). Resolve the current first-response-wins race deterministically (idempotent
  decision keyed by `requestId`; ignore late duplicates).
- **Protocol:** stamp `userId` on the decision broadcast; an `approval.resolved { requestId,
  userId, decision }` event or equivalent.

### 3d — Roles (owner / collaborator / observer)

Per DESIGN §7: owner (machine controller), collaborator (send + approve), observer (read-only).

- **Protocol/daemon:** per-session (or per-machine) role grants; enforce write/approve by role;
  surface roles in presence. Chorus-AIDLC's resource×action grid is a reference if finer scoping
  is needed.
- Depends on identity (3a) and likely real auth (relay, Phase 0) for trustworthy enforcement.

### 3e — Async approval fallback (HumanLayer) *(defer)*

When no human is actively viewing, route an approval to a ContactChannel (Slack/email) so an
authorized engineer can approve out-of-band (DESIGN §7). Evaluate the HumanLayer SDK rather than
building from scratch. Lowest priority; depends on 3c + roles.

## Build order

1. **3a** — identity + presence + attribution (foundation; everything else needs identity).
2. **3c** — multi-viewer approval + audit (high user value; needs 3a's identity).
3. **3b** — turn-lock (optional; needs user testing).
4. **3d** — roles (needs identity; benefits from relay auth).
5. **3e** — async fallback (defer; needs 3c + roles).

3b and 3c order is interchangeable; 3c is sequenced first for user value.

> **Deferred follow-ups:** small, intentionally-deferred items from each subsystem's review are
> tracked in [phase3-deferred-followups](../phase3-deferred-followups.md), to be fixed together
> once all Phase 3 subsystems have landed.

## Dependencies on other phases

- **Relay (Phase 0):** presence "at scale" and trustworthy identity/roles ultimately want the
  relay. Phase 3 runs over the **current local WebSocket transport** (multiple clients connect to
  one daemon), which is sufficient to build and demo 3a–3d single-machine. Cross-machine presence
  lands with multi-machine (Phase 5) + relay.
- Nothing in Phase 3 blocks on P2P (Phase 4).

## Open questions (settle in each sub-project's brainstorm)

- 3a: does the agent receive the raw text or a name-prefixed message? (Leaning raw; attribution
  is a client-render concern.) How is `name` chosen/edited in the client?
- 3b: strict turn-lock (reject non-holder sends) vs purely advisory? — needs user testing.
- 3c: which humans may approve before roles exist (3d)? (Interim: any connected collaborator.)
- 3d: are roles per-session or per-machine, and where are grants stored without the relay?

## Post-implementation review follow-ups (2026-06-09)

Found while reviewing the merged 3a–3c code (3a+3b+3c are all merged). These are *undocumented*
gaps — issues in the implementation that were not already captured in a spec's out-of-scope list.
File references are to the merged code at review time. Each item names the owning subsystem; the
subsystem specs (3b/3c) carry the detail in their own "Known gaps" sections.

**Correctness (prioritise):**

- **[3b] Turn state is not replayed on attach.** `SessionManager.attach()` re-broadcasts presence
  but never `emitTurn`, and `turn` is ephemeral (not in the replay buffer, unlike `user_message`/
  `approval_resolved`). A client opening a session where someone already holds the keyboard shows
  "Keyboard free" until the next turn change. Also affects reconnect. Fix: reply the current `turn`
  to the attaching connection. (`packages/daemon/src/manager.ts` `attach`; `SessionPanel.tsx`.)
- **[3c/client] The GUI only ever surfaces the *first* `permission_request` of a session.**
  `pending = events.find(kind === "permission_request")` returns the first match for the session's
  lifetime; once resolved the decided badge sticks and a *later* prompt is never shown/decidable in
  the GUI. Pre-existing (Phase 1b) but surfaced by 3c. The CLI handles sequential prompts correctly.
  (`packages/client/src/components/SessionPanel.tsx`.)

**Consistency:**

- **[3a] Inconsistent identity fallback** for connections that never sent `client.hello`: `input`
  falls back to `command.userId`, while `decision`/`acquireTurn`/`releaseTurn` use `identityOf(ctx)`
  → `anon-<connId>`. Harmless in practice (clients always send `client.hello`) but the paths should
  agree. (`packages/daemon/src/manager.ts`.)
- **[3c] `decision` does not validate that the `requestId` is actually pending** — it records an
  audit entry + emits `approval_resolved` for any id; idempotency only dedups repeats.
- **[3b] Turn-lock is allowed on read-only (`human-started`) mirrors** — `acquireTurn` does not
  check session class, so a viewer can "hold the keyboard" where no one can send. Cosmetic.

**Minor / cosmetic:**

- **[3b] `expiresAt` uses real `Date.now()`**, not the injectable `now()` clock (cosmetic; affects
  only fake-clock tests).
- **[3b/3c] CLI noise:** prints every `turn` change to stderr even without `--lock`, and echoes its
  own `approval_resolved`.
- **[3a] `client.hello` re-sent mid-connection** updates `ctx.identity` but existing presence only
  refreshes on the next `attach`, so a mid-session rename does not propagate.
- **[3a/3b/3c] `stopAll()` clears `connections`/`turns`/`resolved`** but not `mirrorResumeIds`/
  `takenOver`/`claimedNativeIds` (shutdown-only; negligible).

Already fixed during review: turn timers leaking on `stop`/`stopAll` (commit `d70da90`).

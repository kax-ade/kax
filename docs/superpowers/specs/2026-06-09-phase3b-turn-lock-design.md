# Phase 3b — Turn-lock (advisory concurrency) design

> Status: Design · Date: 2026-06-09 · Implements DESIGN.md §7 (Multi-Human, "soft
> turn-lock") and the `turn.acquire`/`turn.release` + `turn` schemas designed-but-unbuilt
> in §8. Settles the §13 open question ("shared-queue vs turn-lock") in favour of an
> **advisory** model, with strict enforcement deferred.

## Summary

3b adds a per-session **turn token** — "the keyboard" — with at most one holder at a
time, so collaborators can see who is currently driving a session and avoid typing
competing instructions mid-turn. The token is **advisory**: the daemon never blocks or
rejects input based on it. `session.input` from a non-holder still flows through the
existing shared queue to the agent. The token exists only to drive UI ("Alice holds the
keyboard") and the social convention around it.

This is the smallest of the Phase 3 subsystems. It is purely additive over 3a
(identity + presence + attribution) and changes **no existing send path**.

## Relationship to 3a

This spec **assumes 3a is built.** It depends on:

- `ReplyContext.identity` (`CallerIdentity { userId, name }`) and `connectionId`, set by the
  transport from `client.hello`.
- The `SessionManager` connection registry and its `onDisconnect(connectionId)` hook.
- The `Viewer { userId, name }` protocol type.
- The existing broadcast-to-all event fan-out (clients filter by `sessionId`).

No 3a code is modified beyond additive changes (new union members, a new `onDisconnect`
branch). If 3a slips, 3b cannot be implemented as written.

## Locked decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| Enforcement | **Advisory** (no gating of `session.input`) | DESIGN §7 says "soft turn-lock"; §13 flags that competing-instruction enforcement "needs user testing with real pairs." Advisory is lowest-risk and validates the UX before we risk frustrating collaborators. |
| Wire representation | **Dedicated `turn` event + `turn.acquire`/`turn.release` commands** (Approach A) | Matches §8 verbatim; keeps each event single-purpose (presence = who watches, turn = who holds), the codebase's established style. Folding a holder into `presence` was rejected as conflating two concerns and churning the 3a schema. |
| Identity source | **`ReplyContext.identity`**, not a `userId` field on the command | 3a already made ctx the single source of identity truth (`session.attach`/`detach` carry no `userId`). A deliberate, documented divergence from §8's *illustrative* `userId` on `turn.*`. |
| Auto-release | **Idle timeout (default 60s)** + **holder-disconnect release** | A lease prevents a forgotten lock from blocking the cooperative signal indefinitely; disconnect-release (reusing 3a's `onDisconnect`) avoids a ghost holder after a crash/close, at near-zero cost. |
| Contested acquire | **No stealing** — acquiring a turn held by another user is a no-op that re-emits the current `turn` | Cooperative model: the requester learns who holds it rather than yanking control. Idle timeout + disconnect-release handle stuck holders. |
| CLI | **Turn participant** via a `--lock` flag (advisory) | The CLI is just another participant in the same token, consistent with the GUI. Not a separate enforcement mode. |

## Architecture

```
client.hello (3a) ── identity on ctx
        │
turn.acquire/turn.release ──▶ SessionManager (authority)
                                  │  per-session: { holder: Viewer, connectionId, timer }
                                  │  - acquire: grant if free / same user; arm idle timer
                                  │  - release: holder only; clear
                                  │  - idle timeout (60s): clear on fire; re-armed on holder input
                                  │  - onDisconnect: release if the dropped conn held it
                                  ▼
                          emit  turn { sessionId, holder|null, expiresAt|null }  ──▶ all sockets
                                  │
       GUI store.turns ◀─────────┴─────────▶ CLI status line
```

The daemon is the single authority; no distributed agreement is needed (consistent with
DESIGN's "no CRDT" stance). Transport is unchanged — turn commands ride `host.handle`
and the `turn` event rides the existing `onEvent` fan-out.

## Component design

### Protocol (`@cadre/protocol`)

- **Commands** (added to the `ClientCommand` discriminated union):
  - `turn.acquire { type: "turn.acquire", sessionId: SessionId }`
  - `turn.release { type: "turn.release", sessionId: SessionId }`
  - No `userId` field — the daemon stamps the holder from `ReplyContext.identity`.
- **Event** (added to the `DaemonEvent` discriminated union):
  - `turn { type: "turn", sessionId: SessionId, holder: Viewer | null, expiresAt: Timestamp | null }`
  - `holder: null` means free. `expiresAt` is the ISO lease expiry (null when free), so
    clients can show a countdown. Reuses the 3a `Viewer` type and the existing `Timestamp`
    primitive.
- Schema tests assert both commands parse and are accepted by `ClientCommand`, and the
  `turn` event parses and is accepted by `DaemonEvent`, with `holder: null` and a populated
  holder both valid.

### Transport (`@cadre/transport`)

**No changes.** `turn.acquire`/`turn.release` are `ClientCommand`s routed through the
existing `host.handle(command, ctx)`; `ctx` already carries `identity` + `connectionId`
from 3a. The `turn` event broadcasts via the existing `onEvent` fan-out. Clients filter
by `sessionId`.

### Daemon (`cadred`, `SessionManager`)

Per-session turn state, held in a `Map<sessionId, TurnState>` where
`TurnState = { holder: Viewer, connectionId: string, timer: <handle> }`.

- **`turn.acquire`:**
  - If no current holder, **or** the current holder's `userId` equals the caller's: set the
    holder to `identityOf(ctx)`, record `ctx.connectionId`, (re)arm the idle timer, and emit
    `turn { holder, expiresAt }`.
  - If held by a *different* user: no-op except re-emit the current `turn` (so the requester
    learns who holds it). No stealing.
- **`turn.release`:** only the current holder (matched by `userId`) may release. On success,
  clear state, cancel the timer, emit `turn { holder: null, expiresAt: null }`.
- **Idle timeout:** default **60s**, held as a `SessionManager` option so tests can inject a
  short value / fake timer. The lease is re-armed whenever the holder sends `session.input`
  (activity extends the lease) and on a repeat `turn.acquire` by the holder. On fire: clear
  state, emit `turn { holder: null }`.
- **Disconnect release:** extend the existing `onDisconnect(connectionId)` — if the dropped
  connection's id matches a session's `TurnState.connectionId`, release that turn and emit.
- Timer handling must be injectable (a `setTimeout`-like scheduler option, defaulting to the
  global) so the daemon test suite can drive timeouts deterministically.

### Client (`@cadre/client`)

- **Store:** `turns: Map<sessionId, { holder: Viewer | null; expiresAt: string | null }>`, plus
  a `turn` case in `applyEvent` that sets the map entry from the event.
- **Controller:** `acquireTurn(sessionId)` → `send({ type: "turn.acquire", sessionId })`;
  `releaseTurn(sessionId)` → `send({ type: "turn.release", sessionId })`.
- **UI (`SessionPanel`):** a small indicator beside the presence bar:
  - free → a **"Take the keyboard"** button.
  - held by me → a **"Release"** button (+ optional countdown from `expiresAt`).
  - held by someone else → "🔑 {name} holds the keyboard".
  - The **composer stays enabled** in all states (advisory). The indicator is the only
    behavioural change.

### CLI (`cadre`)

- A `--lock` flag on the session command. When set, after `client.hello` the CLI sends
  `turn.acquire`, and on shutdown sends `turn.release`.
- The lease auto-refreshes via the daemon-side activity refresh (the CLI holds the token
  while the user sends input); no extra CLI bookkeeping is required.
- The CLI renders the current holder on `turn` events as a one-line status (e.g.
  "🔑 held by Alice"), so a CLI user can see when a GUI collaborator holds the keyboard.
- Advisory regardless of `--lock`: the CLI can always send; the flag only controls whether it
  grabs and announces the token. A GUI user can acquire if the CLI lease idles out.

## Data flow (happy path)

1. Alice (GUI) clicks **Take the keyboard** → `turn.acquire { sessionId }`.
2. Daemon: session is free → holder = Alice, arm 60s timer, emit
   `turn { holder: Alice, expiresAt: T+60s }` to all sockets.
3. Bob's client stores the holder; his `SessionPanel` shows "🔑 Alice holds the keyboard".
   **Bob can still type and send** — the composer is enabled; his `session.input` reaches the
   agent through the shared queue (and is attributed via 3a's `user_message`).
4. Alice keeps sending input → each `session.input` re-arms her lease.
5. Alice clicks **Release** (or idles 60s, or disconnects) → daemon emits
   `turn { holder: null }`; both clients clear the indicator.

## Testing strategy

- **Protocol:** Zod schema/union tests for `turn.acquire`, `turn.release`, and the `turn`
  event (both `holder: null` and populated holder).
- **Daemon:** acquire on a free session emits the holder; contested acquire by another user is
  a no-op that re-emits the current holder; release by the holder clears it; release by a
  non-holder is a no-op; idle timeout fires and clears (injected short timeout / fake timer);
  the holder's `session.input` re-arms the lease; `onDisconnect` of the holding connection
  releases the turn.
- **Client:** store `applyEvent` populates/clears `turns` from `turn` events; controller sends
  the right commands.
- **CLI:** `runSession` with `lock: true` sends `turn.acquire` after `client.hello` and
  `turn.release` on shutdown; without the flag it sends neither.
- **End-to-end (two clients, one in-process daemon):** Alice acquires → Bob observes the
  holder; **Bob can still send while Alice holds** (the core advisory assertion); the idle
  timeout releases the turn (fake timer) and both clients converge on `holder: null`.

## Out of scope (future)

- **Strict mode (true mutex):** daemon rejects non-holder `session.input` while a turn is
  held. This is the §13 enforcement path, deferred pending real-pair testing. The advisory
  design is forward-compatible: strict mode would add a gate in the daemon `input` handler
  keyed on the same `TurnState`, with no protocol change.
- **Per-session configurable policy** (advisory vs strict toggle).
- **Turn-gated approvals** (requiring the holder to approve) — belongs with 3c.
- **Cross-machine turn state** — lands with the relay (Phase 0) + multi-machine (Phase 5).

## Open questions

- Default idle-timeout value (60s is a starting point; tune with real pairs per §13).
- Whether the GUI should surface a lightweight "request the keyboard" nudge when contested —
  deferred; the no-op-re-emit on contested acquire is enough for v1.

## Known gaps (post-implementation review, 2026-06-09)

Found reviewing the merged turn-lock code; not yet addressed. See also the consolidated list in
[[2026-06-09-phase3-multihuman-overview]].

- **Turn state is not replayed on attach (correctness).** `SessionManager.attach()` re-broadcasts
  presence but never calls `emitTurn`, and the `turn` event is ephemeral — it is emitted only on
  change and is **not** in the session replay buffer (unlike `user_message`/`approval_resolved`).
  A client that opens a session where someone already holds the keyboard renders "Keyboard free"
  until the next acquire/release/holder-input. This also affects reconnect. Fix: on `attach`, send
  the current `turn` to the attaching connection (e.g. via `ctx.reply`).
- **Turn-lock is allowed on read-only mirrors.** `acquireTurn` does not check
  `summary.class === "human-started"`, so a viewer can "hold the keyboard" on a session where no one
  can send. Cosmetic; consider rejecting (or hiding the control) for mirrors.
- **`expiresAt` uses real `Date.now()`** rather than the injectable `now()` clock, so the countdown
  is wall-clock even under a fake test clock. Cosmetic.
- **CLI prints every `turn` change to stderr even without `--lock`.** Noise; consider gating the
  status line on `--lock` or a verbosity flag.
- *Fixed during review:* turn timers leaking on `stop`/`stopAll` (commit `d70da90`).

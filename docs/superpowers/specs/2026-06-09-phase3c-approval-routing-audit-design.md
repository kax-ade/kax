# Phase 3c — Multi-viewer approval routing + audit design

> Status: Design · Date: 2026-06-09 · Implements DESIGN.md §7 (Multi-Human, "approvals
> routing" + "audit who approved what") on top of 3a identity. Resolves the §7
> first-response-wins permission race deterministically.

## Summary

Today a `permission_request` is broadcast to every connected client (each filters by
`sessionId`), and any client can send a `permission.decision`; the daemon forwards the
**first** decision to the agent with no attribution, no de-duplication, and no record of
who decided. 3c makes permission approval a first-class multi-human surface by adding three
things to the daemon's decision path:

1. **Attribution** — every resolved decision is stamped with the deciding human's identity.
2. **Race resolution** — the first decision for a `requestId` wins; later decisions for the
   same `requestId` are idempotently ignored.
3. **Audit** — the resolution is emitted as a replayable `approval_resolved` event (ordered
   right after the `permission_request` in the session's seq stream) and kept in an in-memory
   record, so the transcript and late-joiners show who approved what.

Routing is **not** changed: prompts already reach all viewers via the existing broadcast +
client `sessionId` filter. 3c is purely additive over 3a and changes no existing event's shape.

## Relationship to 3a (and 3b)

This spec **assumes 3a is built.** It depends on:

- `ReplyContext.identity` (`{ userId, name }`), set by the transport from `client.hello`.
- The module-level `identityOf(ctx): Viewer` helper in `SessionManager`.
- `handle(command, ctx)` dispatching with `ctx`.
- The `Viewer { userId, name }` protocol type.

It is independent of 3b (turn-lock); the two can land in either order. No 3a/3b code is
modified beyond additive changes (a new `EventKind` member, an attributed/idempotent
`decision` path, a new transcript render case).

## Locked decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| Approval authority | **Any connected viewer may decide** (interim) | Roles (owner/collaborator/observer) are 3d; real authorization needs roles + relay auth. This matches today's de-facto behavior and the overview's documented interim stance. See [[2026-06-09-phase3-multihuman-overview]]. |
| Race resolution | **First decision wins; idempotent by `requestId`** | The daemon is the single authority; it records resolved `requestId`s per session and drops any later decision for an already-resolved request (no double `respondPermission`, no duplicate event). |
| Audit storage | **In-transcript (replayable event) + in-memory record** | Emitting `approval_resolved` into the session seq stream reuses the existing replay buffer (like 3a's `user_message`), so late-joiners and the transcript show who decided with no new persistence layer. A persistent append-only audit log is Phase 6 hardening (DESIGN §10). |
| Resolution representation | **`session.event` with `kind: "approval_resolved"`** | Riding `session.event` keeps the resolution ordered with the `permission_request` and replayable. A top-level `DaemonEvent` would not be in the replay buffer, weakening the audit story. |
| Attribution source | **`ctx.identity`, fallback to `command.userId`** | Same pattern 3a uses for `session.input`: identity comes from the connection; the command's `userId` is a fallback for unauthenticated callers (e.g. the CLI). `PermissionDecision` keeps its existing `userId` field. |
| Client resolved-state | **Derived from the transcript** (no new store field) | The `approval_resolved` event is already in `transcripts`; the UI matches it to a pending `requestId` rather than maintaining a parallel map. |

## Architecture

```
permission_request (session.event, kind=permission_request)  ──broadcast──▶ all viewers
        │                                                                      │
        │                                          PermissionPrompt (per viewer, approve/deny)
        ▼
permission.decision { requestId, userId, decision, scope } ──▶ SessionManager.decision(cmd, ctx)
                                                                  │
                                                                  │ resolved.has(requestId)?
                                                                  │   yes ─▶ ignore (idempotent)
                                                                  │   no  ─▶ mark resolved (record { by, decision, ts })
                                                                  │          session.respondPermission(...)
                                                                  │          emit approval_resolved (session.event)
                                                                  ▼
   approval_resolved { requestId, userId, name, decision, scope } ──broadcast + replay buffer──▶ all viewers
                                                                  │
              TranscriptView renders "Alice approved <tool>"; PermissionPrompt collapses to decided state
```

The daemon is the single authority; the resolved-set makes the decision idempotent. Transport
is unchanged.

## Component design

### Protocol (`@cadre/protocol`)

- Add `"approval_resolved"` to the `EventKind` enum.
- The event is a `session.event` whose `data` matches a new `ApprovalResolvedData` schema:
  ```ts
  ApprovalResolvedData = {
    requestId: RequestId,
    userId: UserId,
    name: DisplayName,        // 3a primitive
    decision: "allow" | "deny",
    scope: "once" | "session",
  }
  ```
- `PermissionDecision` (command) is unchanged.
- Schema tests assert `EventKind` includes `approval_resolved` and `ApprovalResolvedData` parses.

### Transport (`@cadre/transport`)

**No changes.** `permission.decision` already flows through `host.handle(command, ctx)` with
identity on `ctx`; the `approval_resolved` event broadcasts via the existing `onEvent` fan-out
and rides the session replay buffer.

### Daemon (`cadred`)

- `Session` gains an `emitApprovalResolved(data: ApprovalResolvedData)` method that emits an
  `approval_resolved` `session.event` (reusing the existing `emitEvent`, so it gets a seq and
  is buffered) — mirrors 3a's `emitUserMessage`.
- `SessionManager` tracks resolved requests per session:
  `private readonly resolved = new Map<string, Map<string, { by: Viewer; decision: "allow" | "deny"; ts: string }>>()`
  (outer key `sessionId`, inner key `requestId`). The inner record **is** the in-memory audit.
- `decision(command, ctx)` becomes:
  1. Validate session exists and is not a read-only mirror (unchanged guards).
  2. If the session's resolved-map already has `command.requestId` → **return** (idempotent;
     drop the duplicate/losing decision silently).
  3. Otherwise record `{ by: identityOf(ctx) (fallback command.userId), decision, ts: now() }`,
     call `session.respondPermission(requestId, decision, scope)`, then
     `session.emitApprovalResolved({ requestId, userId, name, decision, scope })`.
- Resolved state is dropped in `stop(sessionId)` alongside the other per-session maps.

### Client (`@cadre/client`)

- **Store:** no new field. The `approval_resolved` event is stored as part of `transcripts`
  (it is a `session.event`).
- **`TranscriptView`:** add an `approval_resolved` case to render a line like
  `"Alice approved: <tool>"` / `"Alice denied: <tool>"`, visually distinct (reuse the existing
  KIND color map).
- **`SessionPanel` / `PermissionPrompt`:** the pending-prompt logic already finds the latest
  unresolved `permission_request`. Extend it to check whether a matching `approval_resolved`
  (same `requestId`) exists in the transcript; if so, render a static "✓ Approved by Alice" /
  "✗ Denied by Alice" badge instead of the live approve/deny buttons. This removes the current
  ambiguity where every viewer sees live buttons for an already-decided prompt.

### CLI (`cadre`)

- Render `approval_resolved` as a one-line status (e.g. `"Alice approved <tool>"`) so a CLI
  viewer sees who decided. The CLI's own `allow`/`deny`/`prompt` decision path is unchanged.

## Data flow (happy path)

1. The agent requests a tool → daemon emits `permission_request` (seq N) to all viewers.
2. Alice and Bob both see a `PermissionPrompt`.
3. Alice clicks Approve → `permission.decision { requestId, decision: "allow", scope: "once" }`.
4. Daemon: `requestId` not resolved → record `{ by: Alice, allow }`, call
   `respondPermission`, emit `approval_resolved { requestId, userId: Alice, name, allow }`
   (seq N+1, buffered).
5. Both clients render "Alice approved" and collapse the prompt to the decided badge.
6. Bob clicks Approve a moment later → `permission.decision` for the same `requestId` →
   daemon sees it is resolved → **ignored** (no second `respondPermission`, no second event).
7. A late-joiner attaching with `fromSeq: 0` replays both the `permission_request` and the
   `approval_resolved`, so it shows the decided state and who decided.

## Testing strategy

- **Protocol:** `EventKind` includes `approval_resolved`; `ApprovalResolvedData` parses a valid
  payload and rejects a missing field.
- **Daemon:** a decision calls `respondPermission` once and emits an attributed
  `approval_resolved` (identity from `ctx`, and a fallback case using `command.userId` when
  `ctx.identity` is absent); a **second decision for the same `requestId` is ignored** (assert
  `respondPermission` called once and exactly one `approval_resolved` emitted); the
  `approval_resolved` event is present in the session's replay buffer.
- **Client:** `TranscriptView` renders the resolved line; `SessionPanel` collapses the prompt to
  the decided badge once a matching `approval_resolved` exists.
- **End-to-end (two clients, one in-process daemon):** Alice and Bob view a session with a
  pending prompt; Alice approves → Bob sees "Approved by Alice" and the prompt resolves; Bob's
  late duplicate decision is a no-op; a third client attaching after the decision replays the
  resolution.

## Out of scope (future)

- **Role-based authorization (3d):** restricting who may approve (owner/collaborator/observer).
  The attribution and audit built here are the foundation that 3d enforces against.
- **Persistent append-only audit log (Phase 6, DESIGN §10):** 3c keeps the audit in-memory +
  in-transcript only.
- **Async / out-of-band approval (3e, HumanLayer):** routing approvals to Slack/email when no
  human is viewing.
- **Server-side targeted routing:** prompts continue to broadcast to all sockets with
  client-side `sessionId` filtering, consistent with 3a.

## Open questions

- Should an `approval_resolved` for a `requestId` whose `permission_request` has scrolled out of
  the bounded replay buffer still render meaningfully? (Edge case; the buffer default is 1000
  events. Acceptable to ignore for v1.)
- When `scope: "session"` is chosen, should subsequent same-tool requests be auto-resolved with
  attribution to the original approver? (Defer; today scope is forwarded to the agent and the
  daemon does not itself remember session-scope grants.)

## Known gaps (post-implementation review, 2026-06-09)

Found reviewing the merged approval-routing code; not yet addressed. See also the consolidated list
in [[2026-06-09-phase3-multihuman-overview]].

- **The GUI only ever surfaces the *first* `permission_request` of a session (correctness).**
  `SessionPanel` computes `pending = events.find(e => e.event.kind === "permission_request")`, which
  returns the first match for the session's lifetime. Once it is resolved, the decided badge sticks
  and a *later* prompt (different `requestId`) is never shown or decidable in the GUI. Pre-existing
  (Phase 1b) but made more visible by 3c's audit focus. The CLI handles sequential prompts correctly
  (it tracks `awaitingPromptAnswer` per request). Fix: track the latest *unresolved* prompt, not the
  first. (`packages/client/src/components/SessionPanel.tsx`.)
- **`decision` does not validate that the `requestId` is actually pending.** It records an audit
  entry and emits `approval_resolved` for any id; idempotency only drops repeats of the same id. A
  bogus/duplicate id still produces an attributed audit record (low risk — the adapter ignores
  unknown ids). Consider validating against an outstanding-request set.
- **The CLI echoes its own `approval_resolved`.** When the CLI auto-decides (`--permissions
  allow|deny`), the daemon emits `approval_resolved`, which the CLI then prints — redundant with its
  own action. Cosmetic.

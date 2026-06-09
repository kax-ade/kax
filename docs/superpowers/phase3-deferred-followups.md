# Phase 3 — Deferred follow-ups

> Status: Tracking · Opened 2026-06-09 · A living checklist of small, intentionally-deferred
> items surfaced while implementing the Phase 3 subsystems. Per the decision to **fix these
> together once all Phase 3 subsystems (3a–3e) have landed**, none of them block their
> originating subsystem. Each was raised in that subsystem's final review and judged
> non-blocking. Parent: [phase3-multihuman-overview](./specs/2026-06-09-phase3-multihuman-overview.md).

## How to use this list

When closing out Phase 3 (after 3e), work through the unchecked items below. Each names the
originating subsystem, the file(s) involved, and why it was deferred. Check the box and reference
the fixing commit when done.

## Follow-ups

### From 3a — identity + presence + attribution

- [ ] **Editable display name in the GUI.** Names currently default to the random `userId`
  (`gui-xxxx`), so the presence bar shows `GU` initials and attribution reads `gui-a1b2c3: …`.
  The 3a spec called for defaulting to the OS username and an editable settings field; neither was
  built. `setName` exists in `packages/client/src/store/store.ts` but is not wired to any UI.
  - **Why deferred:** cosmetic; the engine/protocol attribution is correct. A real user/account
    system (authoritative identity + persisted names) is owned by the relay (Phase 0/6) and will
    supersede the interim client-asserted name anyway.
  - **Fix sketch:** add a small settings field (or connection-bar input) bound to `setName`;
    optionally seed the default from a Tauri OS-username API.

### From 3b — advisory turn-lock

- [ ] **`turn.acquire` is not rejected on read-only (human-started) mirror sessions.**
  `acquireTurn` in `packages/daemon/src/manager.ts` only checks `sessions.has(sessionId)`, not the
  `human-started` class that `input`/`decision` guard against. The GUI hides the turn indicator on
  mirrors (`!readOnly` gate), and the token is advisory, so this is harmless today — but a CLI
  `cadre spawn --lock` pointed at a mirror would acquire a meaningless token.
  - **Why deferred:** advisory + UI-gated; no incorrect behavior, only an inconsistency.
  - **Fix sketch:** in `acquireTurn`, return early (or reply an error) when the session's summary
    `class === "human-started"`.

- [ ] **Lease `expiresAt` countdown is not rendered.** The client store keeps `expiresAt` on the
  turn entry, but `SessionPanel` shows no countdown.
  - **Why deferred:** the spec marked the countdown optional for v1.
  - **Fix sketch:** render a relative countdown from `turns.get(sessionId).expiresAt` in the turn
    indicator.

### From 3c — multi-viewer approval routing + audit

- [ ] **No rollback if `respondPermission` rejects.** In `decision` (`manager.ts`), the `requestId`
  is recorded as resolved and `approval_resolved` is emitted before/independent of the
  fire-and-forget `session.respondPermission(...)`. If the agent's `respondPermission` rejects, the
  request stays marked resolved and the audit event still claims a decision.
  - **Why deferred:** consistent with the advisory-audit design; `respondPermission` rejection is
    not an expected path for the current adapters.
  - **Fix sketch:** if `respondPermission` rejects, either un-record the `requestId` and emit a
    correction event, or surface an error — decide alongside the Phase 6 persistent audit log.

### From 3d — roles

- [ ] **Out-of-band error replies render at their `seq:0` position, not last.** Per-connection
  errors (`replyError`/`emitError` in `manager.ts`) carry a hardcoded `seq: 0`. The client store
  now dedupes by `seq`+`kind` (so they are no longer dropped — see
  `packages/client/src/store/store.ts` `insertBySeq`), but because they keep `seq: 0` they sort to
  the top of the transcript rather than appearing at the moment they occurred (e.g. an observer's
  "observer role is read-only" rejection shows near the spawn status, not after their blocked send).
  - **Why deferred:** functional — the error is now visible; only its position is off. A correct
    fix (append out-of-band notifications last) needs a sentinel seq, which requires loosening the
    protocol `SessionEvent.seq` from `nonnegative()` and a store sort tweak — broader than 3d.
  - **Fix sketch:** allow a sentinel seq (e.g. `-1`) on `SessionEvent`, stamp it on
    `replyError`/`emitError`, and have `insertBySeq` append sentinel-seq events at the end.

- [ ] **CLI does not display the local user's role.** The CLI already renders observer-rejection
  *errors* (they arrive as `error` session.events via the existing handler), but it shows no "you
  are observer/owner" status and no role changes. The 3d plan deferred this ("the CLI has no
  presence UI").
  - **Why deferred:** the CLI is line-oriented; role display is a nicety, and rejections already
    surface as error lines.
  - **Fix sketch:** render `presence` viewer roles (or at least the local user's role) as a CLI
    status line, mirroring how the 3b turn holder is rendered.

## Out of this list (tracked elsewhere)

- Strict turn-lock enforcement, per-machine roles, persistent grants, async/HumanLayer fallback,
  real authZ/authN — these are explicit out-of-scope items in their respective specs and/or are
  owned by later phases (relay Phase 0, hardening Phase 6), not deferred bugs.

# CADRE — Deferred follow-ups

> Status: Living checklist · Opened 2026-06-09 (as the Phase 3 list; broadened to the whole project
> 2026-06-09) · Small, intentionally-deferred items surfaced while implementing the CADRE subsystems
> across Phases 1–3. None block their originating subsystem; each was raised in that subsystem's
> review and judged non-blocking. Parents: the per-subsystem specs/plans under `docs/superpowers/`
> and DESIGN.md §11 (Open Questions / tracked gaps).
>
> **Scope.** This tracks *deferred-but-actionable* items — things we chose not to do yet but could,
> independent of a future phase. Work intentionally **owned by a later phase** (relay Phase 0, P2P
> Phase 4, multi-machine Phase 5, hardening/audit Phase 6) lives under "Out of this list".
>
> **Status 2026-06-09 — Phases 1, 2 and 3 (3a–3e) are all merged.** A holistic re-review confirmed
> none of the items below are fixed yet (only the in-flight turn-timer leak and escalation-stopAll
> symmetry, never tracked here, were resolved in `d70da90`/`e297962`). The highest-value items are
> correctness-but-non-blocking: **turn state not replayed on attach** (3b) and **the GUI surfacing
> only the first `permission_request`** (3c).
>
> **Status 2026-08-11 — engine-side sweep.** A pass over the whole list across `protocol`, `adapter`,
> `transport`, `daemon`, `relay` and `cli` (client-side items untouched, see below) fixed the
> security- and correctness-shaped items: both missing `turn.acquire` gates, decision-request
> validation, decision rollback, the escalation composite key, a daemon-side channel deadline, the
> out-of-band seq sentinel, relay registry visibility, relay-viewer retirement, `session.join`
> idempotence, and machine-key pinning in `@cadre/transport`. A Codex review of that diff surfaced
> six further defects, each fixed and fenced in the same pass — the notable ones being that the
> rollback's correction event was itself out-of-band (so replay and the archive kept the retracted
> claim), that `ContactChannel.cancel` could not reach an escalation whose grace timer had already
> fired, and that a per-socket viewer departure would have retired a daemon attachment another tab of
> the same user was still using. Every fix has a test that dies when the fix is removed (26 mutations
> run). Items **declined** in that pass are marked `[~]` with the reason on the line.
>
> **Status 2026-08-11 — client-side sweep.** The eleven items the engine pass left for
> `packages/client` are now closed, and **the list is empty**: nothing is `[ ]`. Most of them were
> already dead. Four (**21**, **22**, **37**, **38**) predate the views-mode cutover that deleted
> `src/dock`, so the code they describe is gone and — for 38 — the fix sketch's canonicalisation is
> what the cutover shipped. Four more had been fixed and never ticked: the `verified` badge and
> owner-side sharing (`b015b12`, `407d174`), the editable display name (`89ba076`), and the nav
> keydown filter (`c22a322`, which is the *same* listener, not a second one). Only two needed work,
> and one of them was mis-triaged as cosmetic: a refused **spawn** was in fact completely invisible —
> `cadred` answers it on a session id it never registers, so nothing in the UI was watching — and the
> lease "countdown" was a UTC wall-clock time, hours wrong for any reader outside UTC. One item
> (**25**) is declined because the blob it would decrypt carries `{vendor, cwd}` and no title, so it
> is not a client-only change after all. Every new test was checked red against patched source (11
> mutations run). Separately, the residual the engine pass flagged as *"still required, in
> `packages/client`"* — `insertBySeq` treating `seq < 0` as append-last, never deduped — landed in
> `5b2eb34` with the rest of that pass and is verified present.

## How to use this list

Work through the unchecked items at a convenient cleanup point. Each names the originating
subsystem, the file(s) involved, and why it was deferred. Check the box and reference the fixing
commit when done.

Three states, so an item nobody has read is distinguishable from one that was considered and
rejected:

- `[ ]` open — nobody has decided yet.
- `[x]` fixed — with a **Fixed:** line naming the change.
- `[~]` **declined** — deliberately not doing it, with a one-line reason. Reopen it by flipping the
  box back to `[ ]` and saying what changed; do not delete the reason.

## Follow-ups

### From Phase 1a — engine (protocol / adapter / cadred / transport / CLI)

- [~] **Declined (needs a live tool-using Codex turn, not a code change).** **Codex app-server
  interactive approval round-trip not live-verified.** The
  `execCommandApproval`/`applyPatchApproval`/`item/*/requestApproval` → `{ decision }` flow is
  implemented and surfaces as `permission_request`, but has only been exercised against fakes, not a
  live tool-using Codex turn (DESIGN.md §11). Now that 3c attributes/audits decisions and 3e can
  inject them out-of-band, this path matters more.
  - **Why deferred:** the plain reply path is live-validated
    (`CADRE_LIVE_ADAPTER=codex-app-server`); the approval round-trip needs a real tool invocation to
    confirm the reply shape/flow.
  - **Fix sketch:** drive a live Codex turn that triggers a tool approval and assert the approve/deny
    round-trip; codify as an opt-in live test.

### From Phase 1b — desktop GUI

- [x] **Dismissible spawn-failure banner.** ~~Spawn errors surface inline in the transcript and as the
  sidebar entry's error status~~, but there is no dedicated dismissible banner (desktop-gui spec,
  "Deferred / known follow-ups").
  - **Why deferred:** cosmetic; the error is already visible.
  - **Fix sketch:** add a dismissible banner bound to the latest spawn-failure event.
  - **Fixed (2026-08-11 client sweep) — and it was not cosmetic.** The premise was wrong: the error was
    **not** visible anywhere. `cadred` refuses a spawn with `emitError(this.newId(), …)` - a session
    event stamped with an id it mints for the refusal and then never registers - so there is no roster
    entry, no sidebar row and no panel; `applyEvent` files it under `transcripts` where nothing is
    watching. The Spawn dialog closed and *nothing happened*, for every refusal on that path (no
    adapter for the vendor, a `target` that resolves to nothing, a conversation already bound, a
    missing `cwd`). New `SpawnFailure` in the store, correlated in `controller.ts` by the pair of facts
    that make it unambiguous - a spawn of ours is still awaiting its `created`, and the id is one the
    store has never had a session for - and rendered by `SpawnFailureNotice` under `ProjectSwitcher`,
    where the Spawn button that raised it lives. The refused spawn's `selectOnNextCreate` is disarmed
    with it, or the next session created by anyone (a mirror found on disk, a colleague's spawn over
    the relay) would inherit the focus it asked for.
  - **Not done:** correlating the refusal to the *specific* request. `session.spawn` carries no
    `clientMsgId` the daemon echoes back, so two spawns in flight at once can attribute the refusal to
    the wrong one - which names the wrong project in the banner and is strictly better than silence.
    The same protocol change the two take-over correlation items above declined, for the same reason.

### From Phase 2 — read-only mirror + take-over

- [~] **Declined (needs a takeover-correlation design decision — reorder spawn/stop or add a
  takeover-scoped error channel; not a local cleanup).** **Take-over failure is not correlated to the
  originating request.** If the forked-resume spawn
  fails *after* the mirror has been stopped, the error surfaces on the new (unseen) session id and
  the mirror is already gone (`takeover` in `packages/daemon/src/manager.ts`; phase2-takeover plan
  "Out of scope").
  - **Why deferred:** the resume spawn rarely fails for the supported adapters; non-blocking.
  - **Fix sketch:** reorder to spawn-before-stop, or emit a takeover-scoped error on the original
    session id so the failure is visible where the user initiated it.
- [~] **Declined (threading `clientMsgId` through the created lifecycle is a protocol change for a
  case that is still not real).** **Concurrent take-overs are not precisely correlated.** Take-over selects the next app-managed
  `created` session via a simple pending flag, not a per-request correlation (phase2-takeover plan;
  mirrored by the client `takeover` comment).
  - **Why deferred:** multiple simultaneous take-overs are not yet a real case.
  - **Fix sketch:** thread `clientMsgId` through the created lifecycle so the client can match the
    exact session.
- [~] **Declined (a documented Codex limitation, not a CADRE defect; revisit if Codex gains fork
  semantics).** **Codex take-over shares the thread (no fork isolation).** Codex `thread/resume` continues the
  *same* thread, so cadred and a still-open human Codex TUI would share it; mitigated only by the
  idle-terminal convention, not enforced (phase2-codex-mirror plan; readonly-mirror spec §6).
  - **Why deferred:** documented convention; Codex has no file-level fork like Claude.
  - **Fix sketch:** detect/refuse take-over when the source thread looks active, or surface a
    stronger warning — revisit if Codex gains fork semantics.

### From 3a — identity + presence + attribution

- [x] **Editable display name in the GUI.** Names currently default to the random `userId`
  (`gui-xxxx`), so the presence bar shows `GU` initials and attribution reads `gui-a1b2c3: …`.
  The 3a spec called for defaulting to the OS username and an editable settings field; neither was
  built. `setName` exists in `packages/client/src/store/store.ts` but is not wired to any UI.
  - **Why deferred:** cosmetic; the engine/protocol attribution is correct. A real user/account
    system (authoritative identity + persisted names) is owned by the relay (Phase 0/6) and will
    supersede the interim client-asserted name anyway.
  - **Fix sketch:** add a small settings field (or connection-bar input) bound to `setName`;
    optionally seed the default from a Tauri OS-username API.
  - **Fixed:** `89ba076` — Settings ▸ Connection carries a "Display name" field bound to `setName`
    (`components/settings/ConnectionSettings.tsx`), which is the actionable half. Confirmed still wired
    in the 2026-08-11 client sweep.
  - **Not done, deliberately:** seeding the default from the OS username. It needs
    `@tauri-apps/plugin-os` plus a capability grant - a new dependency and a Rust-side permission for a
    default value - and it is moot where it would show most: a relay context announces
    `account.displayName` from enrolment (`controller.ts`), not `s.name`, so the `gui-xxxx` fallback is
    only ever seen on a bare local connection, where the field above fixes it in one edit.

- [x] **Inconsistent identity fallback across commands.** For a connection that never sent
  `client.hello`, `input` falls back to `command.userId` (using it for both id and name), while
  `decision`/`acquireTurn`/`releaseTurn` use `identityOf(ctx)` → `anon-<connId>` / "anonymous"
  (`packages/daemon/src/manager.ts`). The same caller would be attributed differently depending on
  the command.
  - **Why deferred:** harmless in practice — every shipped client (GUI + CLI) sends `client.hello`,
    so `ctx.identity` is always set; this only affects the no-hello path.
  - **Fix sketch:** route all attribution through one helper (`identityOf(ctx)` with the
    `command.userId` fallback folded in) so input/decision/turn agree.
  - **Fixed (2026-08-11 engine sweep):** `identityOf(ctx, assertedUserId?)` in `manager.ts` is now the
    single helper; `session.input` and `permission.decision` route attribution *and* their role
    check through it, so a caller can no longer be one person for attribution and another for
    authorization. Never offered to `role.grant`, whose `userId` names the grantee rather than the
    caller.

- [x] **`client.hello` re-sent mid-connection does not propagate to presence.** The transport
  updates `ctx.identity` on every `client.hello` (`packages/transport/src/server.ts`), but the
  daemon caches the connection's identity at `attach` time, so a mid-session rename is not reflected
  in presence until the next `attach`.
  - **Why deferred:** names are not editable in the GUI yet (see the editable-name item), so a
    mid-session rename can't happen today.
  - **Fix sketch:** on `client.hello`, refresh the connection registry identity and re-emit presence
    for that connection's attached sessions.
  - **Fixed (2026-08-11 engine sweep):** `TransportServer` now hands a hello on to the host unless it is a
    pure handshake (the opening hello of a connection the host has never heard of); `manager`
    answers it with `refreshIdentity`, which re-emits presence for that connection's sessions and
    stays silent when nothing changed. A *first* hello that follows an already-dispatched command
    counts as a rename too - with no token required, commands flow before any hello, so the host
    can already hold a stale `anon-...`.

### From 3b — advisory turn-lock

- [x] **`turn.acquire` is not rejected on read-only (human-started) mirror sessions.**
  `acquireTurn` in `packages/daemon/src/manager.ts` only checks `sessions.has(sessionId)`, not the
  `human-started` class that `input`/`decision` guard against. The GUI hides the turn indicator on
  mirrors (`!readOnly` gate), and the token is advisory, so this is harmless today — but a CLI
  `cadre spawn --lock` pointed at a mirror would acquire a meaningless token.
  - **Why deferred:** advisory + UI-gated; no incorrect behavior, only an inconsistency.
  - **Fix sketch:** in `acquireTurn`, return early (or reply an error) when the session's summary
    `class === "human-started"`.
  - **Fixed (2026-08-11 engine sweep):** `acquireTurn` checks the summary `class` **before**
    `sessions.has`, so a deferred (never-materialised) mirror is refused too. Not merely an
    inconsistency after all: §7.2 R3 makes holding the turn a *precondition* for writing to a PTY,
    so whoever can take it can block the people entitled to write.

- [x] **Lease `expiresAt` countdown is not rendered.** The client store keeps `expiresAt` on the
  turn entry, but `SessionPanel` shows no countdown.
  - **Why deferred:** the spec marked the countdown optional for v1.
  - **Fix sketch:** render a relative countdown from `turns.get(sessionId).expiresAt` in the turn
    indicator.
  - **Partly fixed:** `b015b12` rendered the lease - but as a wall-clock `HH:MM` built from
    `getUTCHours()`, which is not what the item asked for and is wrong for anyone outside UTC: its own
    test pinned the UTC formatting ("does not use local timezone formatting"), so a reader in UTC+8 was
    shown a lease hours from where their clock says it is, and could not tell a live one from an
    expired one.
  - **Fixed (2026-08-11 client sweep):** `formatLeaseRemaining(expiresAt, now)` is a pure countdown
    ("9m left" / "45s left" / "expired"), and `LeaseCountdown` owns the one-second tick - **its own
    component so its own tick is its own re-render**, since putting an interval in `SessionPanel` would
    re-render the whole transcript once a second for one word. `now` is a parameter so the boundaries
    (rounding up, so a lease with 900 ms left never reads "0s"; the window between the deadline and the
    daemon's release event) are testable without faking time globally. An unparseable deadline renders
    nothing rather than "NaNm left" - several tests inject a placeholder.

- [x] **Turn state is not replayed on attach (correctness — prioritise).** `SessionManager.attach()`
  re-broadcasts presence but never calls `emitTurn`, and the `turn` event is ephemeral (emitted only
  on change; **not** in the session replay buffer, unlike `user_message`/`approval_resolved`). A
  client opening a session where someone already holds the keyboard renders "Keyboard free" until
  the next acquire/release/holder-input. This also affects reconnect (`packages/daemon/src/manager.ts`
  `attach`; `packages/client/src/components/SessionPanel.tsx`).
  - **Why deferred:** advisory token, so the stale indicator never blocks anyone from sending — but
    it is genuinely misleading UX, the highest-value item in this list.
  - **Fix sketch:** in `attach`, after replaying the buffer, send the current `turn` to the
    attaching connection via `ctx.reply` (not a broadcast).
  - **Fixed:** `cb2b1a5`.

- [x] **`expiresAt` uses real `Date.now()` instead of the injectable `now()` clock**
  (`armTurn` in `manager.ts`). The lease countdown is wall-clock even under a fake test clock.
  - **Why deferred:** cosmetic; `expiresAt` is display-only and the timer itself uses the injected
    scheduler correctly.
  - **Fix sketch:** derive `expiresAt` from `this.now()` (or pass the clock into `armTurn`).
  - **Fixed (2026-08-11 engine sweep):** `armTurn` derives it from `Date.parse(this.now())`, falling back
    to wall-clock when the injected stamp is unparseable (several tests inject a placeholder, and a
    display-only field must not be able to throw out of an acquire).

- [x] **CLI prints every `turn` change to stderr even without `--lock`.** A CLI session that isn't
  participating in the turn token still emits "🔑 held by …" lines (`packages/cli/src/session-client.ts`).
  - **Why deferred:** noise only.
  - **Fix sketch:** gate the turn status line on `--lock` (or a verbosity flag).
  - **Fixed (2026-08-11 engine sweep):** gated on `lock` in `session-client.ts`.

### From 3c — multi-viewer approval routing + audit

- [x] **No rollback if `respondPermission` rejects.** In `decision` (`manager.ts`), the `requestId`
  is recorded as resolved and `approval_resolved` is emitted before/independent of the
  fire-and-forget `session.respondPermission(...)`. If the agent's `respondPermission` rejects, the
  request stays marked resolved and the audit event still claims a decision.
  - **Why deferred:** consistent with the advisory-audit design; `respondPermission` rejection is
    not an expected path for the current adapters.
  - **Fix sketch:** if `respondPermission` rejects, either un-record the `requestId` and emit a
    correction event, or surface an error — decide alongside the Phase 6 persistent audit log.
  - **Fixed (2026-08-11 engine sweep):** a rejection now runs `unrecordDecision`: the audit entry is
    deleted, the `requestId` is put back on the outstanding list (without which the prompt would be
    permanently undecidable, since a non-pending id is refused), and a retraction is emitted **into
    the session's numbered stream** via `Session.emitStreamError` rather than out of band. Codex
    caught that half: the `approval_resolved` being retracted is in the replay ring and the archive,
    so an out-of-band correction would reach whoever was watching at the time and nobody else.
    - **Residual:** a *second* decision arriving in the window before the rejection lands is still
      dropped as an idempotent repeat and is not re-applied once the request re-opens. Narrow
      (milliseconds, and only when the agent is already failing) and not worth an `applying` state
      machine; the retraction tells the client the request is pending again.

- [x] **The GUI only ever surfaces the *first* `permission_request` of a session (correctness —
  prioritise).** `SessionPanel` computes `pending = events.find(e => e.event.kind ===
  "permission_request")`, which returns the first match for the session's lifetime. Once it is
  resolved, the decided badge sticks and a *later* prompt (different `requestId`) is never shown or
  decidable in the GUI (`packages/client/src/components/SessionPanel.tsx`). Pre-existing (Phase 1b)
  but made more visible by 3c's audit focus. The CLI handles sequential prompts correctly (it tracks
  `awaitingPromptAnswer` per request).
  - **Why deferred:** pre-existing limitation, not introduced by 3c; many sessions only ever raise
    one prompt, so it is non-blocking for typical flows.
  - **Fix sketch:** select the latest **unresolved** `permission_request` (no matching
    `approval_resolved`), rather than the first one found.
  - **Fixed:** `b68118b`.

- [x] **`decision` does not validate that the `requestId` is actually pending.** It records an audit
  entry and emits `approval_resolved` for any id; idempotency only drops repeats of the same id
  (`manager.ts`). A bogus or duplicate id still produces an attributed audit record.
  - **Why deferred:** low risk — adapters ignore unknown `requestId`s, and well-behaved clients only
    decide on prompts they received.
  - **Fix sketch:** track outstanding `permission_request` ids per session and ignore decisions
    whose `requestId` is not outstanding (decide alongside the Phase 6 audit log).
  - **Fixed (2026-08-11 engine sweep):** `pendingRequests: Map<sessionId, Set<requestId>>` is populated
    from the `permission_request` event stream - app-managed only, since a mirror is refused as
    read-only before it reaches `decision` and tracking one would only accumulate ids nothing can
    drain. `resolveDecision` is the sole authority and refuses an id the agent never raised;
    `decision` derives its error reply from that call's return value rather than re-testing the
    rule, so there is exactly one copy of it. Both shipped adapters stamp `data.requestId`
    (`claude/adapter.ts`, `codex-app-server/adapter.ts`) and transcript tails raise no
    `permission_request` at all, so no real flow loses the ability to decide.

- [x] **The CLI echoes its own `approval_resolved`.** When the CLI auto-decides
  (`--permissions allow|deny`), the daemon emits `approval_resolved`, which the CLI then prints —
  redundant with its own action (`packages/cli/src/session-client.ts`).
  - **Why deferred:** cosmetic.
  - **Fix sketch:** suppress the printed line when the resolver `userId` is the CLI's own user.
  - **Fixed (2026-08-11 engine sweep):** suppressed when the resolver `userId` is this run's own. Scoped
    by user rather than by run, as the fix sketch asked - correlating a specific run would need a
    `clientMsgId` on `permission.decision`, which the protocol does not carry.

### From 3d — roles

- [x] **Out-of-band error replies render at their `seq:0` position, not last.** *(daemon/protocol
  half; the client half below is still required.)* Per-connection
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
  - **Fixed (2026-08-11 engine sweep):** `OUT_OF_BAND_SEQ = -1` is exported from `@cadre/protocol`,
    `SessionEvent.seq` is `min(-1)` rather than `nonnegative()`, and `emitError`/`replyError` stamp
    it. Nothing else in the engine reads `seq` as an ordinal: `summary.lastSeq` is fed only from
    `Session` (which numbers from 0), and sentinel events never enter the replay ring or the
    archive.
  - **Still required, in `packages/client`:** `insertBySeq` must treat `seq < 0` as "append last,
    never dedupe". The sentinel alone does **not** fix the P2 symptom - two refusals still collide
    on one `(seq, kind)` pair - so the existing seq+kind dedupe has to be *replaced*, not deleted.
  - **Not tightened:** the schema allows the sentinel on any `kind`, not just `error`. A
    `superRefine` would make `SessionEvent` a `ZodEffects`, which `z.discriminatedUnion` refuses as
    a member - it would break `DaemonEvent`.

- [~] **Declined (a nicety on a line-oriented interface; the part that affects behaviour -
  rejections - already surfaces as error lines).** **CLI does not display the local user's role.** The CLI already renders observer-rejection
  *errors* (they arrive as `error` session.events via the existing handler), but it shows no "you
  are observer/owner" status and no role changes. The 3d plan deferred this ("the CLI has no
  presence UI").
  - **Why deferred:** the CLI is line-oriented; role display is a nicety, and rejections already
    surface as error lines.
  - **Fix sketch:** render `presence` viewer roles (or at least the local user's role) as a CLI
    status line, mirroring how the 3b turn holder is rendered.

- [x] **`turn.acquire` is not gated by role.** The 3c decision path and `session.input` reject
  observers, but `acquireTurn` (`manager.ts`) checks only `sessions.has`, so an observer can still
  "hold the keyboard". The token is advisory (no send), so this is cosmetic, but it is inconsistent
  with the other role gates. (Overlaps the 3b mirror-class item — fix both gates in `acquireTurn`.)
  - **Why deferred:** advisory token; an observer holding it cannot actually send.
  - **Fix sketch:** in `acquireTurn`, reject when the caller's `effectiveRole` is `observer` (and,
    per the 3b item, when the session is `human-started`).
  - **Fixed (2026-08-11 engine sweep):** `acquireTurn` refuses an `observer` with the same
    "observer role is read-only" reply the other write paths use. Fixed together with the 3b
    mirror-class gate, as that item suggested.

### From 3e — async approval fallback

- [x] **`escalations` is keyed by `requestId` alone, not `(sessionId, requestId)`.**
  `scheduleEscalation`/`cancelEscalation` (`manager.ts`) use a flat `Map<requestId, …>`. Adapter
  `requestId`s are generally unique within a session but not guaranteed unique *across* sessions; a
  collision would make `scheduleEscalation`'s `escalations.has(requestId)` dedup skip the second
  session's prompt, or `cancelEscalation` cancel the wrong session's timer. (`resolved` is already
  nested by `sessionId`, so it is unaffected.)
  - **Why deferred:** collisions are unlikely with current adapters; no observed misbehaviour.
  - **Fix sketch:** key escalations by a composite `${sessionId}0000${requestId}` (or nest like
    `resolved`).
  - **Fixed (2026-08-11 engine sweep):** keyed by `escalationKey(sessionId, requestId)`, NUL-separated -
    a dash or a colon can occur inside a real id, and a separator that can appear in a component is
    how two pairs collide on one key. Codex found the collision also lived *outside* the map:
    `ContactChannel.cancel` took a bare `requestId`, so resolving one session's `r-1` recalled
    another session's prompt, and `InMemoryContactChannel`'s own pending map lost the first of two
    identically-named requests entirely. `cancel` now takes `(sessionId, requestId)`. Separately,
    the channel cancel is no longer guarded on the map entry: that entry is deleted the moment the
    grace timer fires, i.e. precisely when the channel *is* waiting and recalling it matters most.

- [x] **No daemon-side timeout on the channel wait.** `escalate` awaits
  `contactChannel.requestApproval(...)` with no timeout; it relies on the channel resolving
  `undefined` itself (the interface documents this). A channel that never resolves leaves a pending
  promise and the prompt unresolved indefinitely.
  - **Why deferred:** the in-memory fake and a well-behaved real adapter self-resolve; no real
    channel is wired yet (see Out of this list).
  - **Fix sketch:** wrap the await in a daemon-side timeout (resolve `undefined` past a deadline),
    and/or make the channel-self-timeout contract explicit + tested in the real adapter.
  - **Fixed (2026-08-11 engine sweep):** `escalate` awaits through `awaitWithDeadline`
    (`channelTimeoutMs`, default 15 min, on the injected scheduler), which resolves `undefined` past
    the deadline and tells the channel to stop. It also closes two holes the bare `await` had: a
    channel that *rejects* became an unhandled rejection (`escalate` is called with `void`), and one
    that throws synchronously still would - so the call is made inside `Promise.resolve().then()`.
    The deadline resolves before notifying, so a throwing `cancel` cannot leave the promise pending
    forever.

### From dock file placement + tab navigation

- [x] **Obsolete (2026-08-11 client sweep): the code under test no longer exists.** **No test re-enters the controller through host events (sync activation/removal echo).** The
  controller unit tests drive `recordActivation`/`recordRemoval` manually; the fake host's
  `setActive`/`removePanel` do not call back into the controller. In production, `openFile()`'s
  `addPanel().setActive()` and the native close button both route through dockview events
  (`onDidActivePanelChange`/`onDidRemovePanel`) into the controller. The dedup-guard + `navigating`
  interaction and the `recordRemoval` path are therefore only spec-validated, not exercised against a
  re-entrant host (`packages/client/src/dock/controller.test.ts`).
  - **Why deferred:** the logic is covered via manual calls and the dedup guard is correct under both
    sync and async delivery; non-blocking.
  - **Fix sketch:** add a fake-host variant whose `setActive`/`removePanel` synchronously fire the
    controller's `recordActivation`/`recordRemoval`, and assert no double-push / correct echo-skip.
  - **Obsolete:** `629682e` (views-mode cutover) deleted `packages/client/src/dock` entirely -
    controller, fake host, dockview and all. VS Code's editor part owns activation and closure now, and
    its own navigation history replaced the controller's panel cursor (`workbench/history.ts` says so
    in as many words). There is no dedup guard, no `navigating` flag and no `recordRemoval` to
    re-enter; writing an equivalent would mean testing the library's editor part, not our code.

- [x] **Obsolete (2026-08-11 client sweep): deleted, which was one of the two options offered.** **`closeTab` double-prunes and is currently unused.** `closeTab` calls `host.removePanel(id)`
  then `recordRemoval(id)` (`packages/client/src/dock/controller.ts`); in production
  `host.removePanel` → `onDidRemovePanel` → `recordRemoval`, so a live `closeTab` would prune twice.
  It is harmless (idempotent) and currently dead — the tab close button uses dockview's `api.close()`
  (`DockTab.tsx`), not `closeTab` — but it is a latent footgun if ever wired up.
  - **Why deferred:** unused in the UI and idempotent; the direct prune is also what the unit tests
    rely on.
  - **Fix sketch:** either delete `closeTab`, or have it only `host.removePanel(id)` and let the
    `onDidRemovePanel` handler own pruning/relabel (and adjust the tests to fire the event).
  - **Obsolete:** `629682e` deleted `src/dock/controller.ts` and `DockTab.tsx` with the rest of the
    dock. The fix sketch's first branch - "delete `closeTab`" - is what happened, so the latent footgun
    is gone rather than fixed.

- [x] **Nav keydown listener does no focus/target filtering.** `useKeybindings` matches the configured
  combo on any `keydown` and `preventDefault`s (`packages/client/src/hooks/useKeybindings.ts`). Safe
  for the shipped defaults (Alt+Left/Right are not text-editing keys), but once the deferred
  shortcut-editing UI lets users bind arbitrary combos (e.g. `Ctrl+]`), this could swallow keystrokes
  inside Monaco or the message input.
  - **Why deferred:** the editing UI is itself deferred; default bindings carry no interception risk.
  - **Fix sketch:** when the editor UI lands, skip dispatch if `e.target` is an editable element
    (input/textarea/contenteditable or inside the Monaco editor).
  - **Fixed:** `c22a322`, and it is the same single listener - `window.addEventListener("keydown", …)`
    in `useKeybindings` is still the only one in the package, so this was not a second hole. It now
    skips a `defaultPrevented` event (a Monaco action that already claimed the keystroke) and, for a
    combo that *is* typing, any `isTypingTarget` - `contenteditable`, `<textarea>`, a text-typed
    `<input>` that is not read-only, and `role=textbox|searchbox|spinbutton`. The filter is
    deliberately narrower than the sketch: it does **not** suppress every event inside
    `.monaco-editor`, because `Alt+ArrowLeft` types nothing and taking history navigation away from the
    editor and the composer - the two panes it is used in most - would trade one silent loss of
    function for another. The shortcut-editing UI landed alongside it, and `isBindableCombo` refuses to
    *record* a bare printable key in the first place, so the two guards close the hole from both ends.

### From Phase 0a (relay core)

- [x] **Uplink reconnects with a stale token after JWT expiry.** `RelayUplink.start()` fetches the
  token once; socket.io auto-reconnect reuses it forever (`packages/daemon/src/uplink.ts`). A daemon
  disconnected past the ~1h TTL reconnects with a dead token and stays offline until restart.
  - **Why deferred:** 0a sessions are short-lived dev runs; re-auth flow touches the same code 0b
    rewrites for forwarding.
  - **Fix sketch:** on `connect_error` with "unauthorized", re-run challenge/verify and reconnect
    with the fresh token (socket.io's `auth` callback form makes this clean).
  - **Fixed:** `7433bd5` — `RelayForwarder` uses socket.io's auth-callback form, re-running
    challenge/verify on every connection attempt.

- [x] **`readRelayConfig` does not validate the file shape.** Bare `JSON.parse` cast
  (`packages/cli/src/pair.ts`); a malformed relay.json yields an uplink with undefined fields and a
  confusing startup warning instead of a clear error.
  - **Why deferred:** the file is machine-written by `cadre pair`; manual corruption is the only path.
  - **Fix sketch:** zod-validate and warn "relay.json invalid — re-run cadre pair".
  - **Fixed:** `df61044`.

- [x] **Tests exercising `cadre up` need `CADRE_CONFIG_DIR` isolation.** `defaultConfigDir()` falls
  back to the real `~/.cadre`; no current test passes `relay: true`, but any future `up`-path test on
  a paired dev machine would dial the real relay.
  - **Why deferred:** latent only; no such test exists today.
  - **Fix sketch:** set `CADRE_CONFIG_DIR` to a temp dir in any test that reaches `startDaemon` with
    `relay: true` (note for the 0b test plan).
  - **Fixed:** `888295b` — codified in `packages/cli/src/daemon.relay.test.ts`.

- [x] **No index on `Session.machineId`.** `listSessions` filters by `machineId` but
  `packages/relay/prisma/schema.prisma` declares no `@@index([machineId])`; Postgres seq-scans.
  - **Why deferred:** irrelevant at single-team scale.
  - **Fix sketch:** add the index + migration alongside the next schema change (0b/0c).
  - **Fixed:** `c68e698`.

### From Phase 0b (E2E forwarding)

- [x] **Client-side machine-key pinning.** *(enforcement landed; the pin still has to be supplied -
  see below.)* `KeyGrant.senderPublicKey` is relay-asserted; a malicious
  relay could substitute its own keypair and MITM the boxed key grants.
  - **Why deferred:** 0b proves the encrypted forwarding path with an explicit trust boundary;
    grant pinning belongs with the Phase 6 hardening pass.
  - **Fix sketch:** pin the machine public key out-of-band at pair time (it is already in
    `relay.json`) and have clients verify grants against a pinned key list.
  - **Fixed (2026-08-11 engine sweep):** `RelayTransportClient` takes `pinnedMachinePublicKey`; a
    `KeyGrant` whose `senderPublicKey` is not the pinned key is refused and logged loudly, so a
    relay that substitutes its own keypair plants a key that is never used and the session simply
    never becomes readable - the correct failure. Unset, the client keeps 0b behaviour, because a
    client with no out-of-band copy of the key has nothing to check against and refusing to work at
    all would be worse than the boundary it documents.
  - **Still required:** *supplying* the pin. The owner's own host has the key in `relay.json`; a
    sharee has no out-of-band copy at all, so the share flow (or `cadre login` / the desktop relay
    settings) has to record one. Until a caller passes the option the shipped path is unpinned.

- [x] **Relay reply fan-out.** ~~Over the relay, `ctx.reply` events broadcast to the scope room rather
  than targeting the requesting client (`RelayForwarder.sendEvent`).~~
  - **Fixed in Phase 3R:** replies carry `RelayFrame.targetUserId`; the relay routes them to the
    requesting user's `user:<id>` room only.

- [~] **Declined (the sealed meta carries no title to decrypt, so this is not a client-only change).** **Pre-connect registry session titles in the machine picker.** The 0b spec (§8) calls for
  decrypting each registry session's `encryptedMeta` via granted session keys for human-readable
  titles before connecting; the shipped picker lists machines only — titles appear post-connect via
  the normal `session.list`.
  - **Why deferred:** the picker is functional without session previews; pre-connect decryption
    needs extra registry/key fetch orchestration in the GUI.
  - **Fix sketch:** on picker expand, `GET /machines/:id/sessions` + `GET /machines/:id/keys`,
    unbox the grants, then `secretboxOpen` each `encryptedMeta`.
  - **Declined (2026-08-11 client sweep):** the blob does not contain what the item wants to show.
    `RelayForwarder` seals exactly `{ vendor, cwd }` (`packages/daemon/src/forwarder.ts`), so the whole
    key-grant unboxing pipeline would buy a list of working directories, not "human-readable titles" -
    getting those needs `summary.name` added to the sealed meta, which is a **daemon** change and
    outside this package. And the value is small even then: `RelayControls` already labels each machine
    with its vendors (`machine.capabilities`) and its online dot, which is the part of a preview that
    decides whether to connect. Reopen it together with the daemon-side meta change if the picker ever
    needs to be chosen from rather than merely connected through.

### From Phase 0c (relay presence)

- [x] **GUI `verified`-badge rendering.** Relay-authenticated viewers now carry `verified: true` and
  daemon-local ones `verified: false`, threaded all the way to the client, but the presence UI does
  not yet distinguish them visually.
  - **Why deferred:** the data plumbing is the 0c deliverable; the badge is UI polish owned by a
    later presence-UI pass.
  - **Fix sketch:** in the client presence rendering, show a verified marker (and/or de-emphasize
    unverified local viewers) keyed off `PresenceViewer.verified`.
  - **Fixed:** `b015b12` — the viewer bar (`SessionPanel`, `aria-label="viewers"`) draws a ✓ marked
    `aria-label="verified" title="relay-verified"` for `v.verified === true`, beside the crown/eye role
    glyphs. Asserted end to end by `e2e/scenarios.spec.ts` ("multi-human presence shows viewer and turn
    state"). Confirmed in the 2026-08-11 client sweep.
  - **Not done:** `PresenceAvatars`, the compact per-row indicator in the chat list, still shows only
    initials and role. It is 14 px of avatar with no room for a second glyph, and the full bar it
    summarises is one click away.

- [~] **Declined (tuning without measurement is guessing; needs real multi-node load data).**
  **Presence TTL tuning + heartbeat source.** Redis keys use a fixed 90s TTL refreshed by a
  per-socket 30s `setInterval` (socket.io heartbeats aren't surfaced as an event); both are
  constructor-tunable but unmeasured at scale.
  - **Why deferred:** the interval-driven refresh is correct and cheap for single/few-node relays;
    tuning needs real multi-node load data.
  - **Fix sketch:** drive `touch()` off the transport's actual ping/pong if exposed, and size the
    TTL against observed reconnect windows (Phase 4/6 telemetry).

- [~] **Declined (needs two live relay nodes sharing one Redis — a `CADRE_LIVE_RELAY` harness that
  does not exist yet; lands with the Phase 5/6 multi-node work as the item itself says).**
  **Multi-relay-node convergence is untested.** The socket.io Redis adapter + shared Redis state
  are wired (`server.ts`, behind `REDIS_URL`) to fan rooms + presence across relay nodes, but every
  test runs a single node — no test proves a viewer on node A is seen by a watcher on node B.
  - **Why deferred:** the adapter is a maintained library trusted to do this; the 0c spec (§8) scopes
    out multi-node deployment, and single-node presence is fully covered by the live Redis test.
  - **Fix sketch:** a `CADRE_LIVE_RELAY` test that starts two `attachLive` servers sharing one Redis
    and asserts a join on one surfaces in the other's `session:<id>` room (lands with Phase 5/6
    multi-node work).

### From Phase 3R (machine sharing)

- [~] **Declined (a targeted lifecycle reply is not sufficient on its own — relay-mode `runSession`
  must also join the `session:<id>` room after learning the id, or it still receives nothing; proving
  that end to end needs the 3R e2e harness).** **`cadre spawn --machine` cannot learn its sessionId
  over the relay.** `runSession` keys off
  the broadcast `status/spawned` session event, but over the relay broadcast session events go to
  the `session:<id>` room — empty at spawn time, so the spawner never receives it and input stays
  buffered. Pre-existing 0b gap surfaced by the 3R e2e (which discovers sessions via the registry
  REST instead, like the GUI does).
  - **Why deferred:** the GUI flow (registry → attach → targeted replay) is unaffected; fixing the
    CLI needs either registry polling in `runSession` or a targeted spawn confirmation.
  - **Fix sketch:** reply the `created` lifecycle (or the spawned status) via `ctx.reply` so 3R's
    `targetUserId` routing delivers it to the spawner; or have relay-mode `runSession` poll
    `GET /machines/:id/sessions`.

- [~] **Declined (explicitly Phase 6, alongside the now-mechanised machine-key pin).** **Client frame
  signatures (trust-removal hardening).** The daemon trusts the relay's
  `senderUserId` stamp; a malicious relay could impersonate users (spec §7 accepted boundary).
  - **Fix sketch:** clients sign frames with their ed25519 key; the daemon verifies against keys
    pinned at share time (Phase 6, alongside the 0b machine-key pinning item).

- [~] **Declined (explicitly Phase 6, spec §7 hardening ladder).** **Per-user scope keys + rotation →
  real revocation/unshare.** Shares are irrevocable this
  phase (role downgrades are enforcement-only; the sharee keeps decryption keys).
  - **Fix sketch:** per-(machine,user) keys, rotate on revoke (Phase 6; spec §7 hardening ladder).

- [x] **Owner-side GUI sharing.** Sharing is CLI-only (`cadre share`); the machine picker has no
  share affordance and sharees have no visibility into what is shared with them.
  - **Fixed:** `407d174` — `SharePanel` lists a machine's current shares with their roles, offers the
    other enrolled users with their online state, and creates a share at `collaborator`/`observer`;
    it renders "only this machine's owner can manage shares" for a non-owner rather than a bare error.
    Reached from a per-machine **share** button in `RelayControls`' roster and from `ProjectSwitcher`
    via `ShareDialog`. The sharee half followed from the engine sweep's registry-visibility fix:
    `GET /machines` now returns owned **plus shared** machines, so a sharee's roster *is* the list of
    what is shared with them. Confirmed in the 2026-08-11 client sweep.

- [x] **Registry visibility filtering.** `GET /machines` lists all machines to any enrolled user;
  tightening to owned+shared is privacy polish.
  - **Fixed (2026-08-11 engine sweep):** `GET /machines` filters by `effectiveRole({ machineId })`
    (owner / share / workspace member; a machine principal sees only itself), and
    `GET /machines/:id/sessions` is gated the same way, with the uniform 401 `/keys` already uses -
    so "exists but not yours" stays indistinguishable from "no such machine". Session ids and their
    live status are not public just because the payload is sealed.
  - **Not done:** the filter is a role lookup per machine. A single-query store method would need
    the two-store treatment for a cost this list already calls irrelevant at single-team scale.

- [~] **Declined (an explicit spec scope guard, not a deferred bug).** **Per-session shares.** The grant schema is ready (`KeyGrant.sessionId`); the share model,
  REST, and room auth are per-machine only this phase (spec scope guard).

- [x] **Repeated `session.join` inflates relay viewer counts.** A socket re-sending `session.join`
  (e.g. retry loops) increments the 0c per-user count each time, but disconnect decrements once per
  session — Redis TTLs self-heal the leak; the in-memory tracker can ghost a viewer. Surfaced by the
  3R e2e's retried attach.
  - **Fix sketch:** make `session.join` idempotent per (socket, sessionId) in the live layer (skip
    `addRelayViewer` when the socket already joined that room).
  - **Fixed (2026-08-11 engine sweep):** `session.join` is idempotent per (socket, session), and the
    join path now rechecks `socket.connected` after its authorization awaits - a disconnect landing
    during those awaits had already walked `joinedSessions` before this one was in it, so the
    resuming join would have registered a viewer nothing could ever clean up (Codex).

- [x] **Daemon-side relay viewers are never disconnected.** Relay attaches register manager
  connections keyed `relay:<machineId>:<userId>`, but the relay never signals a user's disconnect
  to the daemon — `manager.onDisconnect` only fires for local WebSocket clients. A disconnected
  relay user therefore lingers in the daemon's 3a viewer snapshot and resurfaces in merged presence
  as a permanent `verified: false` ghost. Pre-existing with 0b's single shared slot; 3R's per-user
  demux turns it into one ghost per user who ever attached.
  - **Fix sketch:** relay forwards a viewer-left signal to the machine uplink on user disconnect
    (the relay already tracks per-socket joined sessions for 0c presence), or the daemon expires
    relay connections on a TTL.
  - **Fixed (2026-08-11 engine sweep):** new `RelayViewerLeft` (`relay.viewer.left`): the relay emits it
    to `uplink:<machineId>` on `session.leave` and on socket disconnect, and `RelayForwarder`
    answers with `manager.releaseRelayViewer`, which drops the attachment and releases any turn it
    held. Emitted **only when the user's last socket for that session has gone** - the daemon knows
    a relay viewer by one connection id per *user*, so a per-socket departure would have retired an
    attachment another tab of the same person was still using (Codex). The cached per-user identity
    is deliberately left in place, for the same reason. This was never only a cosmetic ghost: a
    lingering viewer keeps `hasViewers` true, and that is the test deciding whether an unanswered
    permission prompt escalates out of band at all.

### From the VS Code services workbench

- [x] **Obsolete (2026-08-11 client sweep): both ends of the thread were deleted.** **`EditorPanel` never attaches the service's `modelRef`.** The design's *service-opened* mode
  (spec §4.1) is only partly realized: the panel reuses an existing URI-keyed model, which gives
  model identity for every path a user can reach today, but it still runs its own
  `stat` → `MAX_BYTES` → `readFile` and never receives the `IReference<IResolvedTextEditorModel>`
  that `openEditor` was handed.
  - **Why deferred:** the only producers of service-opened editors right now are quick-open and
    go-to-definition, and both target files inside the session `cwd` the panel can read itself.
  - **Why it will matter:** it becomes wrong once the extension host lands (spec §11) and language
    servers resolve models the filesystem does not back — untitled buffers, generated sources,
    `.git` revisions.
  - **Fix sketch:** thread the `modelRef` through `DockController.openFile` into `EditorPanel` as a
    second mode that skips the read path and disposes only the reference.
  - **Obsolete:** `629682e` deleted `EditorPanel` and `DockController` both. Editors are opened by VS
    Code's own `IEditorService` against a `cadre://<machineId>/<path>` URI, and the `cadre:`
    `IFileSystemProvider` (`workbench/fsProvider.ts`) is what reads them - so model resolution *is*
    the service's, there is no second read path to skip and no `modelRef` to thread anywhere. The
    "why it will matter" case is answered by the same cutover: a resource the filesystem does not
    back is a URI on some other scheme, which the editor part resolves without consulting us.

- [x] **Obsolete (2026-08-11 client sweep): the fix sketch's canonicalisation is what the cutover shipped.** **A lower-cased Windows drive letter can still fork a file panel.** Routing upper-cases the
  drive (`src/workbench/routing.ts`) so one file yields one panel id, but `DockController`'s
  user-opened path builds its id from the session `cwd` the daemon reported, which is whatever the
  spawn command or path picker supplied. A session opened as `c:\repo` therefore produces
  `file:c:/repo/a.ts` from the Explorer and `file:C:/repo/a.ts` from a service-initiated open — two
  panels for one file, with independent dirty state.
  - **Why deferred:** every path today comes from the picker or `process.cwd()`, both of which
    upper-case the drive on Windows, so it needs a hand-typed lower-case drive to trigger.
  - **Fix sketch:** canonicalize in `filePanelId()` itself rather than at each caller, so the panel
    id is drive-case-stable no matter which entry point produced the path.
  - **Obsolete:** `2a2110c`/`629682e` replaced `filePanelId()` and `routing.ts` with one URI
    constructor, and it canonicalises exactly where the sketch asked. `toUriPath` lower-cases the drive
    letter **unconditionally** (`workbench/fsProvider.ts`), and the authority is lower-cased because
    `URI.toString()` does - so `C:\repo\a.ts` and `c:/repo/a.ts` produce the identical
    `cadre://m-1/c:/repo/a.ts` whichever entry point supplied the path, and VS Code keys the editor and
    its dirty state off that one URI. Fenced by `workbench/fsProvider.test.ts` (both spellings, and the
    idempotence of a second pass). The *other* case-folding approximation the item's neighbours mention
    - `roots.ts` folding on the **UI host's** OS rather than the addressed machine's - is a separate,
    still-documented one and only affects root deduplication, never editor identity.

### From retiring the TypeScript daemon

- [ ] **Re-point the archive interop fence at the reader that is left.**
  `crates/cadre-archive/interop/verify-rust-archive.mjs` is the **Rust → TypeScript** half of the
  archive fence: it makes shipping TypeScript read an archive the Rust archiver sealed, which is the
  check that decides whether a Rust daemon may write to a real archive. Its oracle was
  `packages/daemon/src/archive/fork.ts`'s `downloadAndDecrypt`, deleted with that package.
  - **State today:** the script now *refuses to run* without `CADRE_FORK_ENTRY` rather than
    defaulting to a path that no longer exists. That is deliberate — its step (2) does the crypto
    itself and would otherwise still print `OK`, fencing the *format* while silently losing the half
    that fences the *code path* (the grant filter, the `(keyId, index)` sort, the double base64, the
    concatenation). The TS → Rust direction is unaffected: `tests/fork.rs` still opens the frozen
    two-epoch archive from `packages/crypto/src/vectors/golden-vectors.ts`.
  - **Fix sketch:** adapt it to `packages/client/src/crypto/archive-reader.ts`'s `readArchive`, now
    the only shipping TypeScript archive reader. Not a path change: the signature is
    `readArchive(contents, inputs)` and it takes the viewer's own key material rather than a machine
    key, so the wrap re-tagging the script already documents needs rewriting for that shape.
  - **Not a CI regression:** this harness is a documented two-step manual procedure and is run by
    neither `cargo test` nor any workflow, which is why the workspace suite stays green without it.

- [ ] **A live-PTY GUI suite against the Rust daemon.** `packages/client/e2e/pty-live-sync.spec.ts`
  was deleted when `packages/daemon` was, and it is the only coverage loss of that change. It drove
  the **TypeScript** `SessionManager` and the **TypeScript** `ClaudePtyAdapter` in the test process,
  against a real `claude` under a real `node-pty` — and both of those halves are exactly what the
  Rust port retired, so there was nothing left for it to be pointed at.
  - **What it covered, and what still does.** Nine cases over the seam between a PTY's bytes and the
    vendor's own JSONL transcript (design §3.1): one process behind two views; a chat turn landing
    once and in order with the tailer as its only writer; a message over the CLI's paste threshold
    being submitted rather than left in the editor; typing refused while another connection holds
    the turn; opening the terminal view *not* claiming the keyboard; a pty binding with no
    transcript explaining itself; and three approval cases (Allow runs the tool, Deny tells the
    model who refused, an expired request withdraws itself). The Rust daemon has its own pty adapter
    and its own tests for the daemon half; **the client half of these nine is uncovered.**
  - **Why not migrated with the other ten suites.** Two of its fixtures are constructor arguments of
    the TypeScript manager with no out-of-process spelling — `vendorTranscriptPath` omitted (the
    reachable configuration behind defect #93) and a compressed `approvalDeadlineMs` (the whole of
    the expiry case). And it may not be re-pointed at the scriptable fake: the file's own header says
    every other terminal gate fakes the agent and that none of them can see these properties,
    because they are properties of a seam only a real CLI has. A fake-backed rewrite would be the
    weakened version rather than the migration.
  - **Fix sketch:** a new spec driving `cadre up` with **no** `CADRE_FAKE_ADAPTER`, spawning
    `mode: "pty"` so the shipping `ClaudePtyAdapter` launches a real `claude`; the adapter spy's
    facts (cols/rows/pid) come off `pty.snapshot` and the roster off `session.list`. The two fixtures
    above need daemon-side expression first — the most likely shape being a transcript-path override
    and an approval-deadline override on the pty adapter's own configuration, not new test-only
    environment variables.
  - **Not a CI regression:** the suite was in neither `pnpm test` nor
    `pnpm --filter @cadre/client test:e2e`, and it spends real API calls, so it only ever ran when
    somebody ran it by hand.
  - **Mostly done (#211, `fix/211-live-pty-suite`).** `packages/client/e2e/pty-live-sync.spec.ts` is
    back, out of process, with **seven of the nine** cases and its own config
    (`pnpm --filter @cadre/client test:pty-live`; `testIgnore`d from the default suite because it
    needs a credentialled `claude` and half of it bills). It reads D9's gate off the daemon's own
    `daemon.info` advertisement and **throws** rather than skipping, naming the two lines to restore.
    Three corrections to the sketch above, all found by running it:
    - **`pty.snapshot` carries no pid**, so "one process, two views" is proved by the ring's `seq`,
      the session identity and the screen's persistence instead. A pid field on `pty.snapshot` is the
      honest way to get the original assertion back.
    - **still open: the two fixtures.** The transcript-path and approval-deadline overrides were not
      invented, because they are product surface on gated code. Cases 6 ("a pty binding with no
      transcript explains itself") and 9 ("an expired approval withdraws itself") are therefore the
      two that stay uncovered, and the spec's header carries the same record.
    - **it found a live defect on its first run**, which is the argument for the whole exercise:
      opening a terminal view to read it *does* claim the turn lease against `claude` 2.1.218,
      because the TUI answers a cursor query and `isTerminalReportOnly` excludes cursor reports on
      purpose (`CSI 1;2R` is also modified F3). `pty.ts`'s two measurements — "focus reports are the
      only unsolicited input" and "*if* a future TUI asks for the cursor position" — were both
      falsified and are corrected there. Whether to admit the report is a decision about §7.2 R3 and
      is **not** made: the case is pinned to the loss and names the inversion.

- **An in-flight reply outlives the machine it was asked of.** A `session.history` page already on
  the wire when a machine leaves still reaches `applyHistoryPage` and rewrites the slice that
  `removeMachineSessions` has just cleared. Found by Codex reviewing #481 and **confirmed**, but
  deliberately not fixed there: it is general rather than particular to history. No pending-request
  map in `packages/client/src/store/controller.ts` is cancelled on machine removal — every one of
  them relies on its own deadline instead — so a fix belongs at that layer, as one change, rather
  than as a special case bolted onto the newest caller. Noted in the code at the `applyHistoryPage`
  call site. See the windowed-loading design, Track B.

## Out of this list (tracked elsewhere)

Intentional scope owned by a later phase or by an explicit spec out-of-scope — not deferred bugs.

**Phase 3:**

- Strict turn-lock enforcement, per-machine roles, persistent role grants, real authZ/authN —
  explicit out-of-scope items in their specs and/or owned by later phases (relay Phase 0, hardening
  Phase 6).
- **Real `ContactChannel` adapter for 3e** — the async-fallback *mechanism* (escalate on no-viewers,
  inject via `resolveDecision`) is built and tested against `InMemoryContactChannel`, but the actual
  HumanLayer/Slack adapter and its inbound delivery (cadred HTTP webhook or polling) + credentials
  are an explicit follow-up behind the `ContactChannel` interface, per the 3e spec. With no channel
  configured (the default), the daemon never escalates.

**Phase 1–2:**

- **Automatic reconnect** (desktop) — drop-detection, backoff retry, the reserved `"reconnecting"`
  status, and auto re-`session.list`/re-`attach`. Manual reconnect works today; lands with the
  Phase 4 transport work (desktop-gui spec).
- **PTY mirror** (VibeTunnel-style raw terminal output) — transcript tail only; deferred with the
  PTY scope (readonly-mirror spec).
- **Take-over attribution/audit** — `userId`/`clientMsgId` ride the `session.takeover` command but
  are not recorded; lands with the audit log (DESIGN.md §10, Phase 6).
- ~~**Sidebar grouping by `machineId`**, multi-machine discovery — Phase 5.~~ **Done (Phase 5b):**
  the GUI fans out across machines (`MultiMachineTransport`) and labels each session row with its
  owning machine; spawn is a capability-filtered machine+vendor picker. (Explicit visual *grouping*
  of the sidebar by machine, beyond per-row labels, remains a minor UX nicety.)
- **Persisting the session registry across daemon restarts** — out of scope (readonly-mirror spec);
  sessions are in-memory by design today.
- **Coordinating/killing the original terminal process during take-over** — user convention + UI
  warning, not enforced (readonly-mirror spec).

> Note: the Tauri dev-port `1420 → 3000` change (DESIGN.md §11) is an environment workaround already
> applied, not a follow-up.

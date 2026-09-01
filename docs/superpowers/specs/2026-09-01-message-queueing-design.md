# Message queueing — design

**Date:** 2026-09-01
**Status:** approved, ready to implement
**Components:** `protocol`, `cadred`, `desktop`

## The gap

A message typed while the agent is mid-turn goes straight out the wire. Nothing in CADRE holds
it, and the three send paths disagree about what happens next:

| adapter | `AgentSession::send` mid-turn | what actually happens |
|---|---|---|
| `claude` (`sdk`) | `send_user_message` → a `user` frame on the child's stdin | lands in the **CLI's** own queue; CADRE neither models nor reports it |
| `codex` (`app_server`) | `turn/start` JSON-RPC | a turn is already running; the app-server decides, and a refusal surfaces as a bare session error |
| `pty` | raw keystrokes | interleaves with a live TUI's redraw |

The client makes this reachable on purpose. `packages/client/src/components/transcript/Transcript.tsx`
deliberately does not pass `isRunning` to assistant-ui, because assistant-ui's composer refuses
Enter while `thread.isRunning` — so the composer stays live during a turn and Enter dispatches
immediately. `packages/client/src/store/controller.ts` states the consequence outright: *"the
daemon has no pending-input queue."*

Both vendor CLIs solve this natively and CADRE does not expose it.

## What the vendors do

Measured, not assumed.

**Claude Code 2.1.251** (read out of `~/.local/bin/claude`):

- Typing while busy enqueues; the queue drains after the turn with `inputSource: "queued"`.
- `submitEmpty` calls `I_e({… interruptRunningTurn: x.interruptForSubmit …})`, telemetry
  `input_send_queued_now`. **Enter on an empty composer while busy interrupts the turn and flushes
  the queue immediately.**
- Esc was rebound in v2.1.0 to move queued messages back into the input *without* cancelling the
  run. The spinner's "esc to interrupt" label went stale (openai/claude-code#16905). Ctrl+C is the
  real interrupt.

**Codex CLI**: the banner reads *"Messages to be submitted after next tool call (press esc to
interrupt and send immediately)"*. Two facts in one sentence — Esc is **interrupt + flush now**,
the same gesture Claude binds to empty-Enter; and Codex drains at the next **tool-call boundary**,
not at turn end.

Codex's tracker is mostly *stranded queue* defects:
[#17095](https://github.com/openai/codex/issues/17095) (Esc does nothing),
[#15842](https://github.com/openai/codex/issues/15842) (stuck banner),
[#29629](https://github.com/openai/codex/issues/29629) (queued and later text merge into one
message), [#37974](https://github.com/openai/codex/issues/37974) (queue permanently stranded after
a failed fork). Neither vendor documents what happens to a queue when a turn ends in an error.

Two conclusions carried into the design: **neither vendor discards on interrupt** — both treat a
deliberate interrupt as *flush now* — and **the failure mode to design against is a silently
stranded queue**, not a lost keystroke.

## The core property

The queue lives on the daemon and releases **only at a lifecycle `idle` edge**. Therefore
`AgentSession::send` is called only when no turn is running, and:

- **Claude (`sdk`)** — the frame lands between turns. The CLI's own queue is never engaged, so
  CADRE's ordering *is* the ordering.
- **Codex (`app_server`)** — `turn/start` is only ever issued with no turn outstanding, so the
  mid-turn refusal class disappears.
- **`cadre-acp`** — same, through its own `send`.

**No adapter changes.** `crates/cadre-adapter` is untouched, and that is the design's whole
justification. The trigger is vendor-normalized before we start: `lifecycle.rs`'s `SETTLED_PHASES`
already maps Claude's `result` and Codex's `turn/completed` onto one `StopReason::EndTurn`.

## Daemon state

`crates/cadre-daemon/src/session.rs`, beside the existing `held` @-mention queue:

```rust
/// Messages accepted while the agent was busy, waiting for a turn boundary.
queued: Vec<QueuedMessage>,
queued_bytes: usize,
```

```rust
pub struct QueuedMessage {
    /// Minted by the daemon. The handle `session.queue.remove` names.
    pub id: String,
    pub user_id: String,
    pub name: String,
    pub text: String,
    pub at: String,
}
```

**Capped on two axes**, mirroring the replay ring: `QUEUE_LIMIT` = 32 entries,
`QUEUE_BYTES_LIMIT` = 256 KiB. Unlike `HELD_LIMIT`, which drops the oldest, **the cap refuses the
send** with the ordinary `clientMsgId` echo that hands the draft back. Dropping silently is the
entire Codex bug class above; the repo's own doctrine is that a refusal must be loud
(`ops.rs`'s note on issue #187).

**A message that @-mentions a colleague is held, never queued.** `ops.rs::input` already runs the
mention check before anything else, and a message addressed to a human must reach them now rather
than wait on a machine's turn. No interaction between the two queues beyond ordering.

## Three ways the queue drains

| trigger | behaviour |
|---|---|
| an `idle` edge whose `stop_reason` is `end_turn` | drain, emit the events, one `agent.send` |
| **any delivered `session.input`** | drain in front of it, under the same lock |
| `session.queue.flush` — "Send now" | interrupt if a turn is running, then drain |

The middle row is the `drain_held` rule applied to a second queue, and it is what makes the held
cases below recoverable without a special path: whoever types next carries the queue with them.

Every other settle **holds** the queue, visibly, with its reason:

```
end_turn   -> FLUSH
cancelled  -> hold, shown            (a human pressed Stop; "Send now" is one click)
error      -> hold, shown + reason
exited     -> hold
stopped    -> hold
rebound    -> hold
```

`error` is the load-bearing one. Codex reports a retryable turn failure as an `error` carrying
`willRetry`, the normalizer drops that flag, and `lifecycle.rs` settles it as `_error` — so an
auto-retrying Codex turn looks settled to CADRE. Firing a queued prompt into it would compound a
failure that was about to fix itself. That case is why the automatic trigger is `end_turn` only.

### Where the flush is dispatched

`State::publish_state` is the funnel every lifecycle edge passes through, and `state.rs` may
neither await nor emit. So the edge parks a request (`State::flush_due`) and the async caller
drains it after the guard drops — the same deferral `State::out` already uses for emission. The
flush must not run inside the guard: it emits `user_message` events that re-enter `on_emitted`.

## What the agent receives

One `user_message` event per entry, in order, each attributed, `text` = what that person typed.
The agent receives `entries.join("\n\n")` in a single `send`.

- **Single author** (the common case): no wrapper, and the events are byte-identical to today's.
- **Several authors**: each entry carries `fullText = "From <name>: " + text` and
  `injected: [{ kind: "queued_attribution", chars }]`, adding one member to the open
  `InjectedSpanKind` enum. CADRE already mints `human_side_conversation` there, so this is that
  enum's sanctioned extension rather than a new mechanism. Without it a joined blob would hand the
  model three people's instructions with no way to tell them apart.

Ordering: the flush is triggered *by* the `idle` edge and its first `user_message` drives the
lifecycle straight back to `running`. A viewer sees `idle` then `running`, which is honest — the
turn did end, and a new one started. `note_operation(Send)` after the successful `send` is then a
no-op, exactly as it is for an ordinary send today.

A refused flush takes `ops.rs::input`'s existing correction path: an `error` in the numbered stream
(so the claim and its retraction are in the same place) and the text handed back to its senders.

## Protocol

`packages/protocol/src/events.ts`, with the Rust and Go types regenerated — never hand-edited.

- `SessionInput` gains **`queueWhenBusy?: boolean`**, absent meaning today's send-through. The new
  client sets it. An old client is untouched; a new client against an old daemon degrades to
  send-through and simply never receives a `QueueState`, so its strip stays empty. Optional for the
  same reason `mentions` is optional: the existing call sites keep meaning what they meant.
- **`session.queue.remove { sessionId, queuedId }`** and **`session.queue.clear { sessionId }`** —
  act on the caller's **own** entries. Editing and reordering are cut: remove and retype covers it.
- **`session.queue.flush { sessionId }`** — interrupt if running, then drain.
- **`QueueState { type: "queue.state", sessionId, entries }`** — broadcast on every change
  including when it empties, and replayed on attach. Same shape, delivery and rationale as
  `MentionState`: a map every client filters rather than a per-viewer message the daemon has to
  route by identity.

**`lifecycle.rs` needs no change.** A queued message emits no event at all, and the flush's events
are ordinary delivered turns.

## Client

`packages/client`:

- A `queues: Map<sessionId, QueueEntry[]>` in the store, fed by `queue.state` and cleared on
  disconnect the way `ptyIdle` is.
- `controller.sendInput` sets `queueWhenBusy: true`.
- `isRunning` stays unpassed to assistant-ui — now doubly deliberate, since the composer must
  accept Enter precisely while the session is busy.
- A queue strip between the activity strip and the composer: author, text, a remove control, and
  "Send now" while a turn is running. It reuses the `role="note"` idiom the resume and observer
  notes above the composer already use.
- **The anti-stranding shadow copy.** The client remembers what it queued, as
  `rememberSentText` already does for sends, and returns any entry that disappears without a flush
  into the `sendFailures` draft slot. A daemon restart therefore costs the queue but never the
  text.
- New `en` and `zh-CN` catalog keys, a scenario in `src/scenarios/registry.tsx`, and screenshots
  per `docs/gui-dev-framework.md`.

## Two interactions found while implementing

**A session wrongly stuck in `running` now swallows sends into a queue.** `lifecycle.rs` documents
a real, non-self-correcting state: a background subagent emitting after a genuine `end_turn` moves
the session back to `running`, and the settle that would clear it may never come. Its stated
consolation was that "it recovers the moment they send anything" — and queueing removes exactly
that recovery, because the send now waits instead of producing output. What replaces it is the
strip: a stuck session is the one case where the queue is visibly non-empty, and "Stop and send" is
one click and does precisely what the old accidental recovery did. Worth knowing rather than
worth blocking on, and the reason the strip is not optional.

**A `pty` session cannot accept into the queue but can inherit one.** The enqueue arm is gated on
`!has_terminal`, so the only route is a T1 rebind out of `sdk` mode while messages were waiting —
which settles with `rebound`, which this design holds. `ops.rs::input` therefore carries an
inherited queue into the keystrokes with `queue::carry_line`, flattened with `¶` exactly as the
@-mention carry is, and logs nothing (§7.2 R2 makes the tail the sole writer of a turn really typed
into a CLI). Without it a mode change would strand a queue nobody connected to it.

## Scoped out, with reasons

- **PTY mode.** The vendor TUI implements this feature natively, so CADRE queueing there would
  double-queue. `session.input` keeps writing through and no strip is shown. This also avoids
  reworking `expect_user_message` attribution for a joined multi-author write. An inherited queue is
  still carried — see above.
- **Codex's tool-call-boundary drain.** Unavailable: a mid-turn `turn/start` is refused and a
  mid-turn SDK send lands in the CLI's own queue. The idle edge is the only point that means the
  same thing on every adapter. CADRE's steering is therefore coarser than Codex's by one turn.
- **Reordering and editing.** Remove and retype.
- **Durability.** The queue is out-of-band state, so it is not archived — the archive records what
  the agent saw — and it does not survive a daemon restart or a mirror eviction. The shadow copy
  above is the mitigation.

  **One window it does not close, stated rather than papered over.** The shadow is populated from
  `queue.state`, so a daemon that accepts the frame and dies *before broadcasting* leaves the client
  with nothing to hand back. This is not introduced here — a plain send the daemon accepts and then
  dies on is lost today, for the same reason and with the same silence — and closing it needs a
  provisional shadow entry cleared by correlating the `user_message` echo, which `user_message` has
  no `clientMsgId` to correlate on. Raised by an independent review; accepted.

- **Total memory.** `QUEUE_BYTES_LIMIT` bounds the queued **text**, which is the dominant term, not
  the names, ids, timestamps, attribution labels or separators around it. It is a bound on the thing
  that can grow without limit, not an exact accounting of the final send. Also raised by that
  review.

## Testing

Every item below must fail without the change; break it, watch it go red, put it back.

- **`cadre-protocol`** — schema round-trip for the new command and event; regenerated Rust and Go
  artifacts committed.
- **`cadre-daemon`**, a new `tests/queue.rs` (small, because CI shards by file):
  - a send while `running` is queued and reaches no agent;
  - it flushes on an `end_turn` settle, as one `send`, in order;
  - it does **not** flush on `cancelled`, `error`, `exited`, `stopped` or `rebound`;
  - a delivered `session.input` drains it in front of itself;
  - the cap refuses loudly rather than dropping;
  - an observer is refused;
  - `remove` and `clear` touch only the caller's entries;
  - `flush` interrupts a running turn and then sends;
  - multi-author entries carry the attribution span; single-author entries carry none;
  - an @-mention is held, not queued.
- **`lifecycle.rs`** — a test that the flush's own `user_message` starts a turn, fencing the claim
  that no reducer change was needed.
- **Client** — store ingest, strip render, and the shadow-copy restore
  (`controller.queue.test.ts`), plus a `session-queued-messages` scenario rendered to a screenshot.

### Fixtures that had to change, and why that is the feature working

Three daemon-backed suites went red on the first run, and none of them was a defect. `FakeAdapter`
emits its scripted events once at start and never settles a turn, so a fixture whose script contains
an `assistant_text` leaves the session `running` for the rest of its life — and a message sent into
a session the lifecycle calls busy now waits. Two repairs, chosen per fixture:

- `spawn-mode.spec.ts` scripts a **settle** after its greeting, because that is what a real agent
  does and the fixture was unrealistic rather than inconvenient.
- `e2e.test.ts`, `roles.e2e.test.ts` and `mentions.e2e.test.ts` call `flushQueued` after the sends
  they assert on. It is the gesture a person would use and a **no-op when nothing is queued**, so it
  keeps each test about what it was about — approvals, roles, held mentions — without making any of
  them depend on the lifecycle state.

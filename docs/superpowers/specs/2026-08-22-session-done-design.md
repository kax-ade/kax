# Marking a session done

**Date:** 2026-08-22
**Status:** approved, ready to implement

A per-session "Done" gesture: file a finished conversation away without deleting it. Shared across
viewers, gated by write permission, and surfaced by sorting rather than grouping.

Companion research on whether to *recommend* it: [archive recommendation
triggers](../research/2026-08-22-archive-recommendation-triggers.md). Its conclusion — ship no
automatic recommendation — is decision D7 below.

## 1. Why it is called "Done" and not "Archive"

**"Archive" is taken, and the collision is severe.** In CADRE it means end-to-end-encrypted
transcript backup: the `cadre-archive` crate, `/archives/*` relay routes, the `SessionArchive` /
`ArchiveChunk` / `ArchiveKeyWrap` tables, `Workspace.archiveEnabled`, and a component already called
`ArchivedSessionView`. A `SessionSummary.archived` boolean would be read by anyone who knows that
subsystem as "has an encrypted backup".

Renaming that subsystem was considered and rejected: it reaches relay routes and DB tables, so it
needs a migration and a coordinated deploy — a lot to spend on vocabulary. "Vault" was considered as
its replacement and is *also* taken, by `conversation/vault.rs`, the local owned-transcript mirror
that guards against vendor deletion. Two neighbouring "keep the transcript safe" concepts sharing a
word would read worse than the collision being escaped.

Candidate words were checked against the tree rather than guessed. **`shelve` is Perforce's** —
`cadre-vcs/src/perforce_provider.rs` deals in shelved changes and even counts them in `ahead`.
**`complete`/`completed` are already protocol variants** (`ArchiveStatus.complete`,
`ArchiverStatus::Complete`, ACP tool-call `Completed`). `done`, `stow` and `park` are clean.

**"Done" wins because it agrees with the rest of the design.** Gray-plus-strikethrough is the
universal completed-item idiom, so the word and the styling say the same thing. Done-below-active is
what every task list does, so the sort needs no explaining. And requiring write permission plus
refusing while the session runs are both assertions that work is *finished*, not that a list is being
tidied.

## 2. Decisions

| # | Decision | Why |
|---|---|---|
| D1 | The wire name is `done`. The existing archive subsystem is untouched. | §1. |
| D2 | **Shared**, not per-viewer: daemon-side state on `SessionSummary`, broadcast to every viewer. | It is a statement about shared work. It is also the only reading under which "needs write permission" means anything — a client-side filter would need none. |
| D3 | Gated by `refuse_observer`. | The one refusal every write in this daemon shares (`crates/cadre-daemon/src/state.rs:819`). An observer must not re-file someone else's work. |
| D4 | **Refused while `state !== "dead"`** — that is, while `alive` or `occupied`. | Filing something actively writing to your repo hides work in progress, and it keeps the gesture from having to decide whether to interrupt an agent mid-turn. **Not `status`**: the first draft of this decision said `status === "running"` and that was wrong. `status` means the *conversation* is ongoing and stays `running` for a long time, orthogonal to whether a process is live — so it would have blocked Done on most sessions. `state` is exactly the "something is executing it" axis (`events.ts:172`), and `dead` is documented as the normal resting state of a healthy conversation you will resume tomorrow. |
| D5 | Idempotent `session.setDone { sessionId, done }`, not a toggle command. | It crosses a relay, and a retried toggle flips twice. A caller that says what it wants is safe to retry. |
| D6 | **No group. Sort done last, then by activity as before.** Title gray with a line-through. | The user's design. Cheaper than a group — no new fold, no empty-state, and one list to read. |
| D7 | **No automatic recommendation.** | The research: no signal separates abandoned from paused, the target population is an artefact of daemon uptime, and a suggestion adds back the decision the gesture exists to remove. |
| D8 | **Undo toast, not a confirm dialog.** | The action is reversible, and NN/g's finding is that a routinely-shown confirm stops being read while undo keeps working. |
| D9 | Persisted in a `sessionId`-keyed file, loaded once at daemon boot. | §4. |

## 3. Design

### 3.1 Protocol

`SessionSummary` gains one optional field:

```ts
/**
 * Whether somebody has declared this conversation finished.
 *
 * Optional, and **absent means not done** rather than unknown -- unlike `adapters` or `models`,
 * where absence is a peer that does not speak the field. The difference is that there is no harmful
 * default here: a client that has never heard of `done` lists everything, which is exactly today's
 * behaviour.
 */
done: z.boolean().optional(),
```

Omitted rather than sent as `false`, so the roster does not grow a field per session for the common
case.

```ts
export const SessionSetDone = z.object({
  type: z.literal("session.setDone"),
  sessionId: SessionId,
  done: z.boolean(),
  requestId: RequestId.optional(),
});
```

Authored in Zod and **regenerated** into `crates/cadre-protocol/src/generated.rs` and the Go schema —
never hand-edited.

No new event. `emit_lifecycle` broadcasts the whole `SessionSummary`, so the field reaches every
viewer and every `session.list.result` for free.

### 3.2 Daemon

A new arm beside `SessionRename` in `crates/cadre-daemon/src/manager.rs` (~line 656), following
`acquire_turn`'s ordering (`ops.rs:1374`): liveness check, existence check, `identity_of`,
`refuse_observer`, then mutate.

1. Unknown session → `reply_error` naming it, as rename does.
2. `summary.state != Dead` (i.e. `Alive` or `Occupied`) and `cmd.done` → refuse with a sentence
   saying why. Read the state from the *derived* value a viewer would see, not from a possibly stale
   field on the stored summary, or the gate and the UI can disagree about one session. Un-marking is
   allowed in any state: it is the recovery path when a filed session gets awakened.
3. `refuse_observer` → return.
4. Set `summary.done`, write through to the store (§4), `emit_lifecycle`.

`publishable` re-derives `state`, `occupant` and `tracked` on every emit, so `done` must be stored on
the summary and **must not** join that derived set.

### 3.3 Client

**Sort** — `buildChatListModel` currently orders a host's sessions by `lastActivityAt` descending
(`session-list.ts:799`). It becomes a two-key sort: not-done before done, then the existing key. One
comparator change; no grouping, no filtering, and nothing is hidden.

**Row** — `SessionRow` (`ChatList.tsx:224`) renders the title with `line-through` and a muted
foreground when `session.done`. The status dot and timestamp are unchanged: a done session that
ended in error is still an error.

**The button** lives on `SessionHeader`, next to the existing merge/discard actions, not on the row.
A per-row control would need a hover affordance beside the rename pencil in a 3px gap, and the header
is where the other session-level verbs already are. Disabled with a reason when the viewer is an
observer or the session is running, matching how `canStop` is decided (`SessionPanel.tsx:322`).

**Undo** — on success, a toast offering the inverse `setDone`. No confirm dialog (D8).

### 3.4 Persistence

The honest precedent is that there is none: **`session.rename` is in-memory only.** A user-chosen
name is silently replaced by the directory basename on the next restart
(`manager.rs:656` sets it; `state.rs:1744` rebuilds it), and rename is not permission-gated either.
Summaries are never rehydrated — `get_conversation` has no production caller at all.

`done` is nonetheless persisted, because D2 makes it *shared*: a restart that silently un-dones
sessions for the whole team is worse than one that forgets a name.

The obvious home is wrong. A `done` column on the `conversation` table is keyed by
`conversation_id`, which is `None` for every mirrored session until it is awakened
(`state.rs:1750`), so the flag would be unreadable for exactly the sessions that accumulate. It would
also need rehydration machinery that does not exist, and `register_deferred_mirror` (`ops.rs:484`) is
synchronous under the state lock, so a store read cannot happen there.

**So: a small `sessionId`-keyed JSON store, loaded once at boot into a `HashSet<String>`.** The set is
consulted synchronously when a summary is built, and written through on change. This works because a
mirrored session's id is derived from its transcript and is stable across restarts, and because
loading at boot keeps every `await` out of the state lock — the rule this crate is built on.

Bounded: the file is capped, oldest-written evicted first, for the same reason `selectionMemory` is
capped — ids are minted without limit over a daemon's life.

## 4. Out of scope, deliberately

- **Any recommendation, badge or nudge.** D7 and the research.
- **The `cleanup_threat` durability prompt.** The one proactive hint the data supports, and it is a
  different feature: *"the vendor will delete this transcript in N days — keep a copy?"* Marking a
  session done is not the remedy.
- **Making `session.rename` durable or permission-gated.** Both look like bugs next to this feature.
  Worth a follow-up; changing them here would widen a list-tidying change into a session-metadata
  overhaul.
- **Bulk "mark all ended older than N days".** The research ranks it second and it is genuinely
  useful, but it wants the manual gesture and undo to exist first.
- **Excluding done sessions from search.** ChatGPT's decision to do this is the most-complained-about
  part of its archive. Done sessions stay findable.

## 5. Testing

Each item needs a test that fails without the change — break it, watch it go red, restore.

- **Protocol** — a `done: true` summary round-trips; an absent `done` stays absent rather than
  becoming `false`.
- **Daemon** — an observer is refused; an `alive`/`occupied` session is refused for `done: true` but
  allowed for `done: false`; a `dead` session is allowed even when its `status` is still `running`,
  which is the case D4 was corrected for; an unknown session is answered rather than dropped; the
  flag reaches every viewer via
  `emit_lifecycle`; the store round-trips and survives a simulated restart; a malformed store file
  costs the flag, not the boot.
- **Client** — done sessions sort below active ones and the existing activity order is preserved
  *within* each partition; the title renders struck-through; the button is disabled with a reason for
  an observer and for a live session, and offered for a `dead` one whose `status` is still `running`;
  undo sends the inverse.

Note `CADRE_LIVE_RELAY=skip` for the Rust suite, or sixteen `live_relay.rs` tests fail by design and
read as this change breaking something.

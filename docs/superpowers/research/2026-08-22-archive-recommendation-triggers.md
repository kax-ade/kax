# Should CADRE recommend marking a session done?

**Date:** 2026-08-22
**Question:** when, and on what signal, should the UI *proactively suggest* that a user file a session
away — and is such a suggestion worth shipping at all?
**Answer:** no automatic recommendation in v1. The reasoning below is why, and what would change it.

This is research, not a spec. The feature it informs is
[the Done gesture](../specs/2026-08-22-session-done-design.md).

## 1. The signals this codebase actually has

Every candidate was read against its own doc comment, because several fields here mean something
other than what their names suggest.

| Signal | Where | What it really means | Verdict |
|---|---|---|---|
| `status === "ended"` | `packages/protocol/src/events.ts:169` | For a mirror, set by `check_idle` after **five minutes** of no transcript growth (`crates/cadre-daemon-support/src/mirror/mod.rs:135`, `:515`), and flipped straight back on the next write | **Reject.** Oscillates. Fires on a lunch break. |
| `state === "dead"` | `events.ts:208`, doc from `:172` | "the conversation exists; nothing is executing it" — the doc calls it *"a default, not a conclusion"*, and writing to it awakens it in place | **Reject.** True of nearly every row. |
| `tracked` | `events.ts:349` | "does the daemon named by `machineId` have a conversation row" — `.optional()`, so absent means *did not report* | **Reject.** The field's own doc forbids reading `!tracked`. |
| `startedAt` age | `events.ts:300` | For a discovered conversation, when *this daemon first saw the transcript* | **Reject.** Re-dates on restart; measures daemon uptime. |
| `holder === null`, empty `presence` | `events.ts:771`, `store/context.ts:83` | Nobody holds the turn | **Veto only.** In single-user mode this is every row, including the one on screen. |
| `occupant` absent | `events.ts:233` | Present *only* when a signal was positively found | **Veto only.** Absence carries no information. |
| `WorktreeInfo.lastActivityAt` | `crates/cadre-daemon-support/src/projects/worktree_manager.rs` (`last_activity_of`) | ~~`(self.now)()` — the clock at struct construction, **always "now"**~~. **Fixed in #367**: now the newest `modifiedAt` of the sessions running in that checkout, and **absent** when none ever has | **Usable, with the same caveat as the row below** — it is session recency, so it inherits "measures the transcript, not the user". Absence is the common case and means *nothing known*, never *old*. |
| `lastActivityAt` / `modifiedAt` | `packages/client/src/components/session-list.ts:327` | Transcript recency, with a witness rule so replayed mirror events don't read as "now" (#206) | Best available, and still measures the *file*, not the user. |
| `lastSeq === -1` | `events.ts:311` | No events emitted yet | Narrow but real; collides with drafts and with a spawn in flight. |
| `cleanup_threat` | `crates/cadre-daemon-support/src/conversation/vault.rs:56` | The vendor will delete this transcript in N days (Claude's `cleanupPeriodDays`, default 30) | **The only trustworthy proactive fact.** Not an archive signal — see §3. |

**The false-positive mode that kills every staleness rule** is the same one each time: a session that
is quiet because *the human is reading*. Two hours old, `dead`, cold transcript, and the user has it
open on a second monitor with a half-typed prompt. CADRE has an excellent measure of transcript
recency and **no measure of user intent**.

## 2. A structural finding that reframes the question

The roster is not durable, so the pile a recommender would target largely does not exist:

- Mirror discovery adopts only transcripts modified in the last **24 hours**
  (`mirror/mod.rs:133`).
- Listed mirrors are capped at **200**, evicting least-recently-active (`mirror/mod.rs:147`).
- The daemon **never rehydrates summaries** from its conversation store on boot; `get_conversation`
  has no production caller at all.

So the clutter in the chat list is *this daemon run's* clutter. "Suggest archiving sessions untouched
for 30 days" is a feature whose input set is an artefact of daemon uptime.

## 3. External precedent

- **GitHub stale bots** are the cautionary case, and the objection generalises exactly: nobody tracks
  *whose turn it is*, so items waiting on the maintainer get closed as if the reporter went quiet
  ([DeVault](https://drewdevault.com/2021/10/26/stalebot.html),
  [Tomlinson](https://jacobtomlinson.dev/posts/2024/most-stale-bots-are-anti-user-and-anti-contributor-but-they-dont-have-to-be/)).
  They do measurably shrink backlogs ([ACM TOSEM](https://dl.acm.org/doi/full/10.1145/3624739)) — so
  the trade is list length against trust.
- **Arc's auto-archive** works, and its three preconditions are the test to apply: a cheap explicit
  *pin* gesture, total and searchable recovery, and a near-zero cost of being wrong
  ([Arc](https://resources.arc.net/hc/en-us/articles/19228855311127-Auto-Archive-Clean-as-you-go)).
  CADRE fails the third: a session is a resumable conversation with lineage, not a reloadable URL.
- **Chrome Memory Saver** shows the honest fork: when confidence is high and the action is free, *act
  silently*; otherwise say nothing. A prompt is the option Chrome specifically did not take
  ([Chrome](https://developer.chrome.com/blog/memory-and-energy-saver-mode)).
- **Slack** does suggest, and every constraint is instructive: only to the channel *creator*, behind a
  user-level opt-out, and it never acts
  ([Slack](https://slack.com/help/articles/360002062027-Manage-your-channel-suggestions)).
- **Email research cuts against machinery.** Whittaker et al., CHI 2011, 345 users: heavy filers were
  no better at refinding than people who barely filed
  ([ACM](https://dl.acm.org/doi/10.1145/1978942.1979457)). The value of archiving is *eliminating a
  decision*.
- **"Only a suggestion" is not free.** Anticipatory *offering* of help measured no less threatening
  than providing it ([arXiv 2509.09309](https://arxiv.org/pdf/2509.09309)), and routine prompts
  habituate into invisibility — NN/g's "the computer that cried Confirm", which also concludes that
  **undo beats confirmation** for any reversible action
  ([NN/g](https://www.nngroup.com/articles/confirmation-dialog/)).
- **Nobody in this category is asking for it.** ChatGPT has shipped manual-only archive since 2023
  ([OpenAI](https://help.openai.com/en/articles/8809935-how-to-delete-and-archive-chats-in-chatgpt));
  Cursor's users complain about archive *mechanics* — no bulk clear, unclear unarchive — not about
  missing suggestions ([forum](https://forum.cursor.com/t/how-to-unarchive-a-chat-in-the-newest-agents-interface/157523)).

## 4. Conclusion

**Ship none.** Five reasons, weightiest first:

1. No signal separates *abandoned* from *paused* (§1).
2. The target population is an artefact of daemon uptime (§2).
3. A suggestion **adds** a decision, and decision-elimination is the whole value of the gesture (§3).
4. Unsolicited offers are not free, and routine prompts go blind (§3).
5. Every candidate trigger's failure mode is telling a user their in-progress work looks abandoned.

**If a proactive hint is ever wanted, the data supports exactly one, and it is not about filing.**
`cleanup_threat` knows the vendor is about to delete a transcript, which the user cannot see anywhere
in the UI. That is a durability prompt — *"keep a copy?"* — and marking the session done is not the
remedy. It belongs on the session, not the list.

**What would change the answer**, concretely:

1. **A durable roster.** If the daemon rehydrated conversations on boot and stopped evicting at 24h /
   200 mirrors, the list could genuinely reach hundreds of stale rows and the trade inverts.
2. **A real intent signal.** "Never opened in a tab since it was created" is client-side and available
   (`workbench/panes.tsx:337`) and measures *behaviour* rather than a file's mtime.
3. **`merged: boolean` on `WorktreeStatus`, plus a populated `worktreeId`.** "The branch this session's
   work is on is merged" is a genuine done-signal. Today `worktreeId` is hardcoded `None` in both
   summary constructors (`crates/cadre-daemon/src/state.rs:1752`, `:1788`), there is no is-merged
   query in `cadre-vcs`, and `ahead`/`behind` silently change meaning per branch
   (`git_provider.rs:168`).
4. **A cheap "keep" gesture.** Arc's pin. With one, the cost of a wrong guess drops far enough that
   Chrome's answer — act silently, never ask — becomes viable.

If one ever ships, follow Slack: to the one person with standing, occasionally, opt-out, never acting
— and measure acceptance. **A suggestion accepted under half the time should be deleted, not tuned.**

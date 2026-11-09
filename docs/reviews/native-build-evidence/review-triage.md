# Independent review and triage

The implementation was self-reviewed before independent review. Claude's inline native review
failed with HTTP 503, no available accounts. Fresh `codex exec --ephemeral --sandbox read-only`
sessions reviewed the complete inline native sources and frontend/host artifacts separately.
Neither reviewer fetched files or ran tests. Raw CLI transcripts remain under `/tmp`; the specific
defect lists are retained beside this file. These reviews cover the pasted artifacts only.

All eight findings were confirmed against source; none were silently discarded or rejected.

| Review | Finding | Resolution |
| --- | --- | --- |
| Native P1 | Disable during asynchronous guard could miss a paid judge before job registration. | Final enabled/generation check and durable admission share the jobs lock with disable cancellation; deterministic admission-boundary regression. |
| Native P2 | Worker join excluded native private exact checkouts outside the task root. | Native exact-build source custody permits that output directory while preserving owner, machine, task, session and running fences; positive/negative regression. |
| Frontend P2 | Late player selection overwrote a newer refresh. | Publish selection, report and frames together only after generation validation; overlapping selection regression. |
| Frontend P2 | Old poll could roll back a completed mutation. | Operation generation and nondecreasing revision gate each poll publication; delayed poll regression. |
| Frontend P2 | Consent preparation missed transient permission/anchor loss. | Register sticky abort cleanup and anchor watcher before the first native read; transient loss/restore regression. |
| Frontend P2 | Failed polling retained images/current-playing claims. | Invalidate evidence on failed reads, superseding actions and uncertain state; failed-read regression. |
| Frontend P2 | Prompt/reply digests were syntax-checked only. | Recompute SHA-256 before publishing judgment evidence or showing consent; substituted text regression. |
| Frontend P3 | JSON Infinity serialized as null and could imitate an unknown score. | Validate the parsed raw appraisal with the same bounded numeric schema before comparison; overflowing-number regression. |

Review also prompted preserving proof form focus/caret across polling; the corresponding
regression exercises normal rerendering as well as a late poll. Native, host and UI tests use
explicit fake adapters/replies. The actual pinned Claude SDK image submission is separately tested
against a fake CLI, preserving exact image bytes without buying an inference turn.

A third fresh independent inline review of the final fixes found no specific remaining or introduced
defects in the supplied artifacts. See `fix-independent-review.txt`; this is not a claim about code
outside that material or a substitute for the recorded validation.

## Final host authority passes

Self-review added a production authority token binding exact local viewer, actual local machine,
registered project identity/root and actual session workspace. Direct production-seam tests cover
account/project replacement, removal, disconnect, a foreign machine, session-root change and relay
context. A private worker target must preserve the original registered project fence.

The subsequent fresh inline reviews confirmed six additional defects; all were verified against
source and fixed. None were discarded:

| Review | Finding | Resolution |
| --- | --- | --- |
| Authority P1 | Only paid consent remembered temporary authority loss; reads and play/adoption did not. | Sticky subscriptions and teardown latches cover every asynchronous host operation and persist across pending/playing handoffs. |
| Authority P2 | PNG digest verification created an unchecked asynchronous publication gap. | Recheck the sticky guard after verification; authority change during digest regression. |
| Authority P2 | Paid start's final native reply ignored the cancellation latch. | Recheck before publishing the final native response; transient-loss regression. |
| Target P2 | A different preview session could lose and regain permission while native adoption awaited. | Independently watch the selected target session, actual workspace and original registered project. |
| Target P1 | Target watcher began at adoption, missing revocation during opening/pending. | Construct both watchers as soon as the native descriptor identifies the target, before opening; opening/pending regressions. |
| Target P2 | Revoking a second adoption could delete the first active player's selection. | Delete only a playing entry owned by the cancelling guard; two-target regression preserves the first player. |

See the five additional reports, ending in `revoke-independent-review.txt`, whose final one-line
correction review reported no remaining defect in that correction. This is limited to supplied
artifacts. Authority falsification disabled sticky observation and produced three real failed
assertions (read, play and paid-start responses); the original code was restored and the focused
host suite passed. The native admission falsification removed the final enable/generation fence,
produced `assertion failed: refused.is_err()`, then passed after restoration.

## Final player lifecycle review

Eight further hypotheses were triaged after the original fourteen. Five were confirmed lifecycle
defects, two were narrowed to host coordination/cleanup defense by the native uniqueness invariant,
and one was retained as defensive malformed-response cleanup. No finding was silently dropped.

| Review | Finding | Triage and resolution |
| --- | --- | --- |
| Attachment P1 | Displaced player remained alive after its guards were disposed. | Confirmed across different target sessions. Stop the matching displaced run before releasing watchers; pending-attachment regression. |
| Concurrent adoption P1 | Twin successful starts on one frame could orphan a native run. | Reject the production daemon-leak interpretation: the native router holds the runs mutex across same-context/instance admission and insertion and returns ALREADY_RUNNING; both bridges emit identical frame scope. Add a shared host reservation for consistent admission, late response handling and cancellation. |
| Race P2 | A losing adoption cleanup could stop the winner. | Narrowed: the original twin-success schedule is backend-mitigated. Still bind cleanup to the owned run, preserve replacements after cancelled operations, and share the reservation across ordinary and receipt starts. |
| Race P2 | Historical run ID prevented inactive-frame reuse. | Confirmed. Admit an inactive frame despite its retained run ID; regressions cover reuse before and after selection refresh. |
| Race P2 | Malformed capture skipped returned-run cleanup. | Defensive response validation; no production malformed native response was demonstrated. Record returned ID before parsing and stop it on rejection; undefined/null/array cases. |
| Ownership P1 | Poll/inspect cleanup revoked a replacement run. | Confirmed. Capture original operation run ownership; inspection owns no run. Both regressions failed before correction. |
| Ownership P2 | Stale proof record stopped a later ordinary run. | Confirmed under the real one-run invariant. Match nativeRunId in replacement, revocation and teardown. Replacement/teardown regressions failed before correction. |
| Ownership P2 | Synchronous cleanup still started receipt work. | Confirmed from PluginBridgeSession's documented synchronous cleanup contract. Recheck sticky guards and reservation immediately after registration; regression failed before correction. |

The six final regression cases produced five failures before the scoped fixes and all passed after;
the additional authority-loss case was already protected by existing guard invalidation. All 106
focused host lifecycle/observation/execution tests passed. Removing the shared reservation admission
check separately caused three reservation regressions to fail, then all passed after restoration.
Those doubles explicitly reject a redundant native start, matching native ALREADY_RUNNING; they do
not establish overlapping production native success. See the retained attachment, displacement,
race and ownership reports.

The focused scoped-correction review found one additional confirmed teardown defect: disposing the
proof bridge while a receipt RPC remained pending disposed its guards but left the frame reservation
held. Track in-flight adoption cancellation callbacks, invoke them during teardown before disposing
watches, and remove each in finally. A dedicated regression failed before correction because an
ordinary start never reached the native admission path (expected one call, actual zero); after the
fix it reaches native ALREADY_RUNNING while the old request is pending, then stops the late returned
old run. The complete focused lifecycle set passed 107/107. This brings the review record to 23
hypotheses: 20 confirmed defects fixed, two narrowed host-defense findings, and one defensive
malformed-response cleanup.

The fresh independent teardown-fix review returned `None.` for the supplied correction and
lifecycle context. See `teardown-fix-independent-review.txt`. It ran no tests and read no files;
this is limited to the inline artifact, as with the earlier passes.

A separate fresh inline evidence/triage review found no specific factual overclaim or contradiction
in the supplied contract, validation, triage and draft PR description. See
`evidence-independent-review.txt`. It could not inspect PNG pixels or execute validation; final
suite counts were inserted only after actual completed runs, as ordinary factual result updates.

After complete results were inserted, the final factual review found one PR-description wording
issue: it conflated the initial and restarted scenario servers and described the inspected bundle
stamp as merely possible. Confirmed and corrected the PR text to name the production bundle's
`b6f57c090` label and state that the final scenario server restarted after product commit
`47a978ce`. This is an evidence wording correction, separate from the 23 implementation hypotheses.

A fresh inline review of the actual corrected final PR paragraph returned `None.`; see
`provenance-wording-fix-independent-review.txt`. The original factual-review finding is retained
in `evidence-final-facts-independent-review.txt` and triaged above. The clean correction result
does not erase that finding or expand the limits of inline review.

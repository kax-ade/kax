# Spot Evidence Integration Review

Parent #1609 author c9419031 is integrated with plugin #41 at signed reachable
6213c0c7 and main 31171185. The original dated review under spot-evidence/ records historical author
evidence; the results here are from this integration review.

Self-review preceded fresh inline Codex custody, delivery and plugin reviews
using the repository fallback because Claude was unavailable. Reviewers read
pasted artifacts and ran no tools or tests. Findings were verified against
actual callers and source before correction.

Confirmed host corrections:

- A fixed-size transactional database sequence prevents revision reuse after
  deletion/recreation, without accumulating per-document tombstones. Deletion
  blocks edits/saves for that record and fences recovery both during deletion
  and after a deleted snapshot's review.
- Releasing a selected uncertain still no longer erases unresolved Stop state.
  Retry remembers the sealed still for display, but a clear during that retry
  cannot resurrect it. Stop uncertainty is distinct from pixel selection.
- The ordinary Send guard returns a synchronous binding check, run after the
  final await beside dispatch. A changed/disposed composer retains its candidate
  fence instead of authorizing delivery through the old binding.
- Retained ordinary attachments permit JSON metadata and bounded file payloads;
  nested Blob/ArrayBuffer and other non-JSON metadata are refused. Initial
  pending intents cannot inject a preexisting composer snapshot.
- Outbox discard atomically checks scope and removes its operation plus matching
  composer marker in one transaction, so concurrent discards cannot delete a
  replacement operation through the former list/close/delete window.

Plugin corrections include stale private UI/pixel publication, game polling
blocked by evidence refresh, uncertainty binding, discard/replacement cleanup,
operation-owned busy state, recording-read generations, close-save kind/intent,
history presentation and failed-release scrubbing. The clear-mark patch finding
was rejected: evidenceMethods and controller.edit use replacement semantics,
including undefined. A test covers clearing an existing saved mark. All other
review findings were confirmed and corrected. Host focused runs failed three,
two, three, two and one cases before their successive corrections; plugin
follow-ups likewise had red runs. These overlap and are not additive. The
report review's request for explicit regression evidence was accepted.

Focused host core: 78 passed in 11 files, using real fake-indexeddb transactions
and a controlled unit decoder; daemon/plugin global setup was explicitly omitted.
Plugin: 78 passed with no skips after the final plugin corrections. Narrow host evidence/
Transcript ESLint passed. The independent final atomic-discard and release
correction reviews were followed by a fresh final diff review. It found five
concrete plugin defects: sticky action disabled flags; retained host handles
lost during revocation/reset; stale model evidence after a 3D selection change;
an unnecessarily global ten-minute bridge timeout; and stale uncertain-stop
state across an explicit context reset. All five were corrected and covered by
the final package run or direct source verification. The concern that closing
an uncertain still should clear Stop state was rejected because unresolved Stop
must remain blocking and the Retry stop panel stays visible.

Current checkpoint: final main/plugin pin integration, full typecheck, packaged
browser/codecs/model pixels, GUI captures, broad suites and delivery remain due.
An initial full client typecheck failed because the temporary author plugin
checkout lacks current Library/Design/Build/Ideas packages; it is not a pass.
No actual macOS native pixels or gameplay are claimed.

The main integration preserves both documentation sections and combines the
preview fixture's evidence capture with Live controls. Full client TypeScript,
plugin lint/version check (two raised packages), frozen install and prerequisite
builds passed after updating the temporary pin. A typecheck that overlapped the
protocol declaration rebuild failed on missing declarations; its subsequent
sequenced rerun passed. The main-integration source review found no concrete
defect. Its two unverified coordinator guarantees are now covered: Live reads
wait behind the evidence slot, and Stop cancels a queued read. Removing the
actual coordinator wrapper made both tests fail at the missing slot call;
restoring it passed all 20 bridge tests. The mutation also produced one teardown
rejection after failed assertions; it is not a passing run. Focused integrated
core/bridge/delivery validation passed 105 cases. Browser and broad suites remain due.

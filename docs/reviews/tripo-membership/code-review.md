# Implementation review and triage

The implementer reviewed the native credential, approval, job, coin-gate, host and Toolbox paths before an independent inline artifact pass. Claude was unavailable (35-second timeout); a fresh Codex session with low reasoning effort returned a ranked defect list. It received concrete source and diff inline, did not inspect other callers or execute tests.

All six findings were confirmed against source; none was rejected:

1. **P1: independent native routers could race paid submission/export.** A private kernel operation lease now spans reading the receipt, durable intent, provider call and final journal write. The atomic journal write lock remains separate.
2. **P1: a private review could become Basic-plan public output.** Fresh account admission at authorization and dispatch rejects this change before sending; the owner must cancel and review public output again.
3. **P2: known-zero credits were not checked immediately before dispatch.** Fresh admission rejects zero before writing sending intent.
4. **P2: a coin exception could omit its concrete funding source.** The exact request now requires one valid finite/message/automatic funding identity, which remains checked against actual native funding resolution.
5. **P2: retrieving an original could erase an ambiguous export charge.** Separate durable export uncertainty is written before export and retained through original retrieval. It remains visible and blocks new generation and failure-based coin exceptions.
6. **P2: interrupted cache-hit download could silently switch output.** Recovery without the export identity now requires an explicit original choice, without paid replay.

Focused regressions exercise each finding. Verification and follow-up review evidence will be recorded after final execution.

## Follow-up review

A second fresh Codex inline pass returned three findings, all confirmed:

- Dispatch profile admission preceded a potentially slow history read. A fresh native profile now follows the queue/history waits immediately before durable sending intent; delayed-history tests change membership or credits while paused.
- Receipts written before the export-uncertainty field could default to settled. Missing fields are migrated conservatively when an export was attempted without a retained export operator, including an already recovered original. A restart/recovery regression preserves the block.
- The new funding test omitted valid routing/account fields and failed before funding validation. The test now supplies them. This was also observed in the actual red run before the reviewer returned.

The concurrent-submit assertion was also corrected after execution: a duplicate call may legitimately observe the already retained sending receipt while the original call is in flight. It now checks permitted retained state, final original identity and exactly one provider POST.

A final targeted fresh-context pass found that the preliminary pre-history admission could reject an old zero-credit snapshot even after eligibility was restored while queued. Confirmed: the preliminary check was removed; the fresh final check remains authoritative, with a direct queue-admission regression using an old zero snapshot and current positive profile. No review finding has been discarded.

The final small admission-only fresh-session review returned “No defects visible.” This is a textual review of the supplied artifact, not a claim of whole-repository correctness or executed tests.

## Broad-run journal contention

The final workspace run exposed a new Tripo test failure: `revoked_approval_and_private_plan_drift_do_not_make_a_public_request` received recoverable `TRIPO_BUSY` acquiring the private journal lock during refresh. It passed standalone in the same exact binary. Confirmed local contention was handled by a bounded 100 ms lock-acquisition wait before the journal read/write closure, with a new 20 ms contention regression; the separate provider-operation lease remains fail-fast. A fresh independent inline review of this delta returned “No defects visible.”

The final delta was subsequently compiled in the focused 28-test run, and workspace Clippy plus formatting passed. The earlier macOS startup stall affected the broad run only; its owned hung processes were stopped.


## Rendered browser follow-up

Production browser tests exposed a missing Tripo scenario roster and machine-scoped opening for the explicitly chat-scoped membership scenarios. Added the real manifest to the wire-validated roster and reused the native chat opener, preserving the frame's machine-scope restriction. Self-review followed by a fresh Codex inline review of both deltas and surrounding host identity checks reported **No defects visible**. All four production fixture scenarios passed after the fixes; inspected completed-GLB, narrow unresolved-charge warning and Toolbox verified-copy screenshots. This review is limited to the supplied text, and the production fixture run does not exercise a daemon or production provider.

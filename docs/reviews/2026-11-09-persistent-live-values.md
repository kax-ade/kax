# Persistent Live values review and validation

## Design review

Reference audit: Gear Zero `39ae325a`; original `game-values.ts`, shared values,
`game-data-file.ts` and folder hold. Exact parent integrations are recorded in
[the prerequisite review](2026-11-09-live-writer-prerequisite.md).

The implementer reviewed the design first. Claude was given the artifact inline
with no tools; it exceeded the bounded 45-second attempt. A fresh Codex CLI
session reviewed the inline design without filesystem or command access.

All eight findings were accepted and incorporated before the implementation:

1. Define final precommit admission. Cancellation after admission can race the
   rename; any committed rename must mark the captured run stale even after the
   requester disappears. Ambiguous completion must not encourage a retry.
2. State precisely that shared custody fences native admissions and participating
   exclusive operations. Generic fs, sync, shell and external writers do not
   acquire it; they can still race source replacement.
3. Rewalk retained ancestor device/inode identities immediately before replacement.
   Document the remaining nonparticipant directory-movement race.
4. Bind the entire typed native snapshot, including values, to the single-use
   preview token. Schema and sequence alone do not establish equality.
5. Treat the runtime's source hash as cooperative metadata, not independent
   evidence that a build used those bytes.
6. Sync the parent after rename. A parent-sync failure means committed with
   uncertain durability, never a rollback or a retryable precommit failure.
7. Define a closed wrapped/grouped JSON schema and normative limits. Unknown,
   duplicate, unsupported and mismatched input refuses the whole save.
8. No-op previews offer no save token; nonempty previews consume their token
   before save work starts and do not reuse it after unknown completion.

No finding was silently discarded. Review artifacts were supplied inline and
therefore do not establish runtime behavior or coverage of omitted callers.

## Implementation validation

Focused parser, retained-file and router tests cover literal preservation,
strict schema/refusals, file safety, explicit prepare/save, complete snapshot
binding, shared custody, no-op previews and stale captures. Plugin tests cover
explicit-only save, no-op UI, late responses and unknown completion without retry.


## Independent implementation review and triage

After self-review, Claude's inline/no-tools implementation review exceeded its
45-second bound. A fresh inline Codex session supplied four ranked findings;
all four were confirmed against the source and corrected:

1. **Native permit after timeout.** Source queue entries now own the surface
   permit until the classified RPC completes. A timed-out UI waiter cannot
   release it. An unknown RPC outcome ends the surface before releasing native
   serialization; definite precommit refusals preserve temporary controls.
2. **Temporary candidate substitution.** The writer reopens the candidate with
   no-follow and checks its retained inode/type/link count and exact output bytes
   immediately before rename. Tests substitute a regular file, symlink, hardlink
   and contents. The remaining nonparticipant candidate-name/rename race is
   documented alongside destination/ancestor races.
3. **Negative-zero JSON loss.** Persistence now explicitly refuses negative-zero
   runtime numbers before native serialization, and refuses negative-zero authored
   values/bounds in Rust. Ordinary temporary controls remain available. The
   contract no longer claims signed-zero persistence. Removing the native check
   made its regression fail; restoring it made the regression pass.
4. **Reload guidance.** The stale banner now requires rebuilding the export before
   reload, consistent with the source panel and immutable static player.

The reviewer also raised an unproven native IPC caller-scope concern. Rejected
with source evidence: `host_ipc::main_only` wraps the whole application command
handler in `main.rs` and admits only the trusted `main` webview; game/plugin
surfaces cannot invoke these commands. The host bridge separately binds the
current attached frame/run/context. This is not an assumption that frame-supplied
run IDs authorize native calls.

A self-review also added final authorization/connection/generation checks before
publishing successful source results. Postcommit loss reports unknown completion
while retaining unconditional stale bookkeeping. Targeted tests exercise loss
on both sides of commit and prove the actual shared custody stays held after
caller cancellation until the worker exits.


A second inline Codex pass found three publication-boundary defects, all confirmed
and fixed: owner role is now enforced on every central reauthorization (including
capture publication); run/native admission is rechecked after the final awaited
authorization; and the native RPC reply transfers its permit to the caller through
validated token-cache publication. Deterministic tests cover role downgrade, stop
at that final authorization boundary, and reply/publication custody.

The final inline verification found one additional timeout boundary: a waiter
could expire behind renewal while its source RPC later succeeded. Confirmed and
fixed by quarantining host controls immediately on waiter timeout/channel loss,
without cancelling the queued/in-flight driver or releasing its permit. The driver
closes the surface after settlement. The timeout regression asserts both retained
custody and immediate refusal of subsequent host lookups.

The quarantine follow-up identified a receiver-drop race: owning the receiver
inside `timeout` could release a buffered reply permit before quarantine became
visible. Confirmed; timeout now borrows the receiver, publishes quarantine and
clears preparation, then explicitly drops the receiver.

The final quarantine verification returned no remaining concrete defects. A
source-writer mutation removed the candidate exact-byte comparison: its retained
file regression failed because the forged candidate committed. Restoring the
check passed. The explicit-save UI single-use mutation likewise failed, then
passed after restoration.

The complete Rust workspace passed with a freshly built real Go relay (live relay
tests were not skipped). The production desktop build, TypeScript checks, ESLint,
doc links, other TypeScript package suites, Go lint and uncached Go suite against
the dedicated real Postgres database also passed. Final native/browser evidence
and Rust lint results are recorded below once complete.

Rust Clippy for the entire workspace/all targets/all features passed after fixing
a unit-valued lifecycle binding and boxing the large metadata enum variant. The
first shared-target check had reused older protocol check metadata; forcing this
worktree's protocol source fresh eliminated those unrelated missing-field errors.
No generated protocol file was edited. Formatting passes for both workspaces.

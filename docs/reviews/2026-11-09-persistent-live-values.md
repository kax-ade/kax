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
the dedicated real Postgres database also passed. Native/browser evidence
and Rust lint results are recorded below.

Rust Clippy for the entire workspace/all targets/all features passed after fixing
a unit-valued lifecycle binding and boxing the large metadata enum variant. The
first shared-target check had reused older protocol check metadata; forcing this
worktree's protocol source fresh eliminated those unrelated missing-field errors.
No generated protocol file was edited. Formatting passes for both workspaces.


## Native and frontend evidence

The final focused web-preview set passed 59 tests after the lint corrections.
The complete Tauri suite passed 153 tests; both Rust workspaces passed Clippy
with all targets/features and warnings denied. A freshly built CLI and native
probe were copied before handing the shared Cargo target to the next task.
The complete client unit suite passed 562 files / 8,210 tests, with 33 existing
skips. The explicit source-preview/save browser tests passed at 390px and 1280px.
Phone preview/save and desktop save screenshots were opened and inspected;
the source panel fits without horizontal overflow and the stale guidance stays
readable.

The isolated actual-WebKit `source-values` probe passed. It proves: no-op has no
save token; preview leaves bytes untouched; a changed native snapshot refuses
the old preview; a fresh explicit save changes exactly three value literals;
the old source binding then refuses another preparation; and the running game's
current values survive without an automatic build, reset or reload. The captured
game-only PNG was opened and inspected.

The first native run found an expectation error in the probe: typed Rust numeric
values serialize as `120.0`, while its expected literal was `120`. Inspection
confirmed that only the three allowed value literals changed. The probe's one-line
expectation was corrected, rebuilt, and the actual-WebKit run then passed.
There was no product-code change in this correction.

Native command: `node --experimental-strip-types
packages/client/scripts/game-preview-probe.mjs source-values`, with fresh copied
`CADRE_TEST_BINARY` and `CADRE_GAME_PREVIEW_PROBE_BINARY`. Output: `SOURCE_VALUES_PASS
complete_snapshot_refused=true literal_only=true capture_stale=true
automatic_reload=false`, followed by `NATIVE_GAME_PASS`.

CLI SHA-256: `c17fa0958781c67d28d5f1a49b90052ca73900ee011a478b5d39ff970c0b40b6`.
Corrected native probe SHA-256:
`31c7ec148ab86a37791b75f170fc5e117ca52bbe52f4d6d42c19fc2575574bc3`.

The worktree borrows installed dependency files read-only. Vite's default file
allowlist blocked font/Monaco assets outside this worktree during the focused
run, so the broad evidence server uses a temporary local-only config allowing
this checkout and that dependency directory. This config changes no product
source, is not committed, and is removed after the run.

The evidence-only follow-up (this validation record and the probe's `120.0`
expectation) was self-reviewed and independently reviewed inline in a fresh
Codex session. It found no concrete defects. At that evidence checkpoint the
broad Chromium run was still in progress and was not counted as passed.

The complete broad Chromium run then passed: 1,138 passed, five existing skips,
zero failures (19.4 minutes). The timing project ran alone afterwards and passed
its one case at 11.1ms per title frame against the 30ms ceiling. Source preview
and save passed at both widths within the broad run, and the regenerated
screenshots with the dependency assets served were opened and inspected again.

A final release review caught a missing plugin-version increase. The plugin
README requires an increase for every changed plugin, including view/runtime/skill
changes. The check against the exact stacked base `370186cf321cfd785213b0d5d1fde1555613bdca`
correctly failed at `0.1.0 → 0.1.0`; both Game Preview's manifest and package
version now rise to `0.1.1`, and the same check passes for its one changed package.
This follow-up changes release metadata only. The broad browser result above
precedes that metadata correction; final fresh-binary verification follows below.

The final `0.1.1` plugin packages built successfully. A freshly built CLI with
SHA-256 `76e9fd99977403240f3d2a8fcb5c85598954eaf5a7757ac70dba3166070a1908`
then passed the complete client suite again: 562 files, 8,210 passed and 33
existing skips. The focused source preview/save browser cases passed again at
both widths (two passed), and the actual-WebKit source-values probe again
reported `SOURCE_VALUES_PASS` and `NATIVE_GAME_PASS`. Its immutable probe binary
retains SHA-256 `31c7ec148ab86a37791b75f170fc5e117ca52bbe52f4d6d42c19fc2575574bc3`.
The final native evidence directory is
`/private/var/folders/2t/pyhzy35x5x9_fh0f10tl7vjm0000gn/T/cadre-native-game-0Q8sKd`.

The temporary local Vite wrapper was removed and its port 3318 server stopped
with exit code zero. The release metadata and final broad/timing evidence were
self-reviewed and independently reviewed inline in a fresh Codex session; that
pass found no concrete defects. No runtime code changed after the green broad
browser run.

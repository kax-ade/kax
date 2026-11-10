# Nested repository files in coordinated work

This follow-up is based on core #1636 at
`c8bade0f077881a3aa375cd3516238f361df6f17`, pinning plugin #61 at
`62353192fa1794d7a51ae6f6a62b0e90f9a6ea76`. The change after the reviewed
runtime head `c5680c84de96` contains only release metadata evidence and the
plugin gitlink. Its earlier runtime results are provenance, not validation of
this new feature or a refreshed whole stack.

## Source behavior and scope

Gear Zero `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2` records explicit
`versionNested` owner consent (`game-workspace.ts` and the Open Game sheet).
`snapshots.ts:595–674` copies nested contents without Git administration into a
file-bearing fork and commits the conversion. The original keeps its own
repository until owner landing. `nested-repos.ts` and `previews.ts:2141–2155`
then back up `.git`, replace gitlinks with files, and land only with consent.
The folder adoption scanner detects direct child repositories, whereas the
snapshot reader enumerates recursive gitlinks. Files copied from those paths
can themselves contain further repositories. Cadre must therefore inspect
recursive initialized gitlinks, rather than quietly omitting deeper paths.

This is finite consented file adoption, not independent nested branch merges,
submodule remote fetching, a general VCS platform, or an OS sandbox. The
original histories and identities are retained, while the accepted nested files
become part of the parent history at explicit landing. Dirty and untracked user
changes are never automatically committed, reset, cleaned or removed.

## Native snapshot and consent

A shared private per-project adoption store is used by both Project Coordinator
and Game Build (their thread stores are deliberately separate). It records a
versioned, bounded snapshot: original project/parent Git identities and named
branch/HEAD; each nested relative path and parent gitlink; checkout, Git-dir and
common-dir identities; exact committed child HEAD/tree; flattened snapshot
commit; retained snapshot worktree/ref; owner consent; and landing intent/status.
Records and file manifests have explicit entry/byte/depth bounds. Paths are
validated as relative and canonical contained, and symlink administration or
missing/uninitialized gitlinks refuse without starting work. Git uses fixed
argv, disabled hooks/filters/external diff/config inheritance, no remote/network
operation, and bounded output/time.

The native review operation inspects the whole parent tree and initialized
nested repositories recursively, including direct standalone child repositories
that are not yet gitlinks. It rejects staged/dirty/untracked child work and
parent changes outside those reviewed children. Ignored local files remain local
and are not imported. Every ignored child path must also be ignored by the
file-bearing candidate checkout; child-only `.git/info/exclude` rules cannot
silently expose formerly ignored data as parent untracked files. A mismatch
refuses before conversion and requires an explicit compatible ignore rule. A retained isolated worktree replaces nested pointers with
exact committed tracked file trees, recursively flattening initialized children.
Its conversion commit descends from the original parent HEAD and is preserved
before publication. Preview creation never renames original administration,
changes the original index/branch, or writes the original working files.

The entire parent index must match the recorded parent HEAD, including every
reviewed child path. Excluding child paths is permitted only for the unstaged or
untracked directory check, never for staged state. This is rechecked at review,
consent and the last landing gate; a staged gitlink differing from the child's
checkout is a refusal, not another source of adoption input.

Nested Git directories may live inside another nested repository's Git directory.
The record must retain their original identities and compute the corresponding
backup administration paths after all metadata moves; retaining only the old
absolute path would leave deeper history unaddressable. Git-file bytes remain
unchanged. Conversion uses committed bytes; filtered/encoded checkout bytes that
cannot be proven equivalent refuse before snapshot consent or original effects.

The UI shows paths, exact heads, retained-history behavior and the effect of
landing. Accepting that snapshot needs Cadre host confirmation and a fresh native
identity/HEAD/cleanliness check. Consent is bound to that snapshot, rather than a
renderer-provided boolean. New workers and check copies fork the accepted
conversion commit (or a descendant); ordinary parent-only projects keep their
existing behavior. The original parent and all nested histories remain intact
while workers run. Repeated creation uses the same exact file-bearing base.
Parent or child changes require a new review; existing worktrees/refs are retained.

The shared adoption store has a native project-scoped filesystem lock and a
generation/state machine: preparing, reviewed, accepted, landing-intent,
backups-moved, index-converted, files-installed, refs-published, applied. Consent
includes the authenticated local owner and exact generation. Snapshot replacement
and first landing are serialized across G10/G14 through that same lock, which is
held from the final generation check through original effects/publication.
Read-only inspection, owner checks and scheduler admission use shared filesystem
locks, so simultaneous reads do not manufacture false uncertainty. Lock drop
explicitly unlocks before closing, including when a concurrent fork briefly
retains the same open file description.
Preparing or uncertain landing intent blocks both callers; a second caller cannot
replace consent or acquire the same first landing. Interrupted preparation does
not imply consent, and interrupted landing is never treated as a fresh snapshot.

## Work and landing

Existing worktree identity checks, native writer custody, durable checkpoints,
scope checks, worker checks and separate owner landing are reused. File-bearing
worker snapshots retain `no_nested` admission, so a worker cannot quietly create
another invisible repository. Parent create/build admission checks the accepted
snapshot instead of blanket-refusing every original gitlink. Repair forks use
the effective converted base while preserving both source/destination parents.

Landing verifies that the exact accepted conversion is an ancestor of the
checkpointed candidate and that original parent/nested branch, HEAD, identities
and checkout contents still match. Any untracked/ignored destination file that
the candidate would overwrite blocks landing. The retained review and exact candidate worktree must retain their recorded
directory/repository identities and committed HEAD. Their raw tracked bytes and
executable modes must match the commit, independently of Git clean/smudge
normalization. Configured filters and unproven encoding transformations refuse.
G14 must hold a first conversion for explicit owner landing, even when ordinary
automatic landing was configured; prior consent to create a fork is not consent
to modify somebody's original repository.

Before any original effect, a flushed landing intent records the original and
candidate commits, snapshot, branches, identities and fixed backup destinations.
It also retains the exact original index bytes and hash in private authority;
the original and converted commit trees form the immutable tracked-byte manifest.
Ignored/untracked bytes are never imported or rewritten; candidate additions/type
changes colliding with existing ignored/untracked files or directories refuse.
The existing prepared ref transaction locks original HEAD/branch. After fresh
admission, each original `.git` is moved without overwrite to its fixed local
backup, preserving its bytes and directory identity; submodule Git files retain
their original resolved administration. Backups are excluded from the parent's
future `git add` without modifying tracked ignore rules. Protection is proven
under both original and candidate ignore rules before conversion, including
tracked `.gitignore` negations; actual exclusion is rechecked before any move. The exclusion is appended
through an anchored, no-follow owner-controlled regular file with a single link.

Before the first metadata move, the conversion index is prepared and refreshed
using an explicit private alternate `GIT_INDEX_FILE`, leaving the original index
untouched. Conversion then acquires the real original `index.lock` with exclusive
creation and revalidates the exact original index backup bytes under that lock.
A parent staging operation which acquired the lock first survives intact and
causes refusal. A pre-existing lock or backup destination is retained. Before final validation,
conversion also acquires each nested administration’s real `index.lock` and
`HEAD.lock`, plus its common-directory branch and `packed-refs.lock`, in a
deterministic deduplicated order. These exclude ordinary child staging and
reference updates through relocation. Cleanup uses held directory descriptors,
which follow moved administration rather than deleting at a recreated `.git`
path. Packed topic branches may lack loose-ref parent directories; those empty
Git administration directories are created at explicit first landing under fresh
admission before acquiring the corresponding lock, without rewriting references. Crash-retained Git locks block terminal reconciliation until manually
inspected and cleared. Late native
admission is repeated before the exclusion effect and each no-overwrite metadata
move. The prepared conversion index is flushed and atomically installed under
the held lock without changing tracked files, then the existing
checked two-tree update installs the candidate. Reference publication changes
HEAD directly from the original commit to the reviewed candidate. The final
record marks success only after exact branch/index/HEAD checks.

Failures after intent retain backups, worktrees, refs and uncertainty. They never
replay conversion or overwrite a backup. A daemon restart does not infer that an
unknown worker stopped or that a Git transaction succeeded. Further original
mutations stay blocked pending explicit inspection/reconciliation; no generic
reset/clean/rollback is used to hide an uncertain partial landing. A disconnected
or disabled caller must fail the last admission gate before the first original
effect, following the existing native landing fences.

Every original-effect boundary records durable progress, while inspection derives
the actual state from identities, backup positions, branch/HEAD, index tree and
tracked checkout bytes rather than trusting that progress marker. A read-only
inspection operation returns the original-index backup, original/candidate refs,
metadata paths and a concrete classification: unchanged original, partial
conversion/manual recovery required, or fully installed candidate. After a crash
the owner may restore the recorded original state or complete the recorded
candidate manually; native reconciliation changes receipts/custody only and
requires a distinct owner confirmation plus full terminal-state verification.
Original-restored requires the original branch/HEAD/index tree/tracked bytes and
all original metadata identities in their original locations. Landing-complete
requires the candidate branch/HEAD/index tree/tracked bytes and all metadata
identities in their recorded backup locations. Mixed states or intervening edits
remain held. Reconciliation never resets, cleans, renames, replays a landing, or
silently discards newer files. Even a crash after successful reference publication
but before receipt publication must use this verified path before releasing custody.

A disposable real-Git probe retained the original through fork edits, then
renamed metadata, built the conversion index and attempted the two-tree update.
Its first attempt failed with `Entry 'game/file.txt' not uptodate`: an index
created without checkout needs explicit `update-index --refresh` before the
two-tree update. The corrected probe, including preparing/refreshing an alternate private index
before moving metadata and atomically installing it under the real lock, passed
with the nested history still
addressable and the landed parent clean. This validates the Git sequence only;
it is not an implemented-product, ref-transaction or crash-recovery test.

## Acceptance and validation

- Real Git standalone nested repo and initialized submodule, including a deeper
  gitlink: review/consent, file-bearing fork, actual edit/commit/checkpoint,
  original unchanged before landing, explicit landing, bytes correct and original
  Git administration/history still addressable afterward.
- Parallel work/check copies share the exact frozen conversion base; G14 scope
  checks account for nested file edits, and first conversion cannot auto-land.
- Dirty/staged/untracked and ignored files survive refusals; missing gitlinks,
  source edits, destination/admin/branch replacement, backup collision and stale
  review fail closed. Injected partial effect/restart retains uncertainty without
  replay. Connection/disable/writer fences are exercised at the actual boundary.
- Test a real concurrent parent staging operation at a deterministic pre-index-lock
  barrier: the staged blob and exact index bytes survive conversion refusal.
  Existing index locks and late backup collisions are never overwritten.
- Test staged parent gitlinks inside the reviewed set, concurrent G10/G14 review
  replacement/consent/first landing, and crashes before/after every effect boundary
  including ref publication. Inspect each actual state; verify original-restored
  and landing-complete reconciliation, and refusal when either includes new edits.
- New regressions are falsified against missing guards and restored green. The
  implementation gets self-review then an independent inline-artifact review;
  every finding is triaged, fixed as applicable and reverified.
- Run repository full Rust with real relay, client/nonclient/real-Postgres Go,
  all lint/typecheck/build/doc-link checks, focused and standard browser suites,
  and inspect wide/narrow UI screenshots under coordinated shared resource leases.

G09 is deferred and OAuth excluded. No merge, auto-merge, paid-provider request,
registry publication or production account write is authorized for this lane.

## Design review

Self-review preceded independent review. Claude produced no output within 45s;
a fresh ephemeral Codex high-effort pass timed out after 180s. A fresh low-effort
inline Codex pass returned three concrete design defects: parent staged state
inside reviewed children was not explicitly excluded; recovery terminal-state
inspection/reconciliation was underspecified; shared G10/G14 generation/custody
transitions were underspecified. All three are confirmed and addressed above.
No finding was rejected. Runtime implementation and tests must establish these
requirements; this text review does not execute them.


Updated-design review: Claude again timed out after 45s. A fresh low-effort
Codex inline pass found one P1: parent locks alone leave ordinary nested Git
staging/reference writers able to race metadata relocation. Confirmed; the
design now requires real nested index/HEAD/branch/packed-refs custody and
post-lock validation, held across no-overwrite metadata moves with anchored
cleanup. Existing locks refuse, and crash-retained locks prevent reconciliation.
This changes the design; native implementation and regression validation follow.

Native inline review found one P1: `review` verified an old local snapshot clone
whose retained identity/commit had not been updated. Confirmed; the local and
durable snapshots now receive the same retained identity before final review
verification, and the local exact commit is assigned before frozen verification.
Existing real-Git review/consent tests exercise this path; native green is pending.

Follow-up native review found two more concrete issues: configured clean filters
could execute in status before refusal (P1), and acceptance omitted frozen-copy
verification (P2). Both confirmed. Filter refusal now precedes cleanliness
commands for each parent/child; a sentinel regression proves no clean driver
runs. Acceptance verifies retained identity/revision/raw bytes and current ignored
data compatibility. Existing frozen-copy tamper regression covers consent refusal.

Further native review found two P2s: tracked ignore negations can override
info/exclude, and packed topic branches can lack loose-ref parent directories.
Both confirmed; original/candidate backup exclusion is preflighted before moves
and rechecked after exclusion append; lock parents are created under late native
admission. Real-Git negation refusal and packed topic-branch landing tests added.
UI review found one P2: failed post-consent inspection left stale writes enabled.
Confirmed; the accepted result is retained and uncertainty blocks further writes
until successful refresh, with a dedicated regression. No findings rejected.

Final follow-up found a P2 crash window between publishing the index backup and
recording landing intent. Confirmed; backup publication now flushes a private
temporary file and persists without overwrite. An Accepted retry can reuse only
byte-identical private backup custody; changed backups refuse and remain intact.
A fault immediately after backup publication tests both retry and tamper refusal.
UI follow-up found a P2 failed startup/explicit inspection path enabling writes
without current nested state. Confirmed; state starts uncertain, project/nested
refresh publishes together, and failed inspection blocks writes until a complete
refresh. Successful nested-only inspection cannot clear earlier uncertainty.

Final self-review also excluded nested repositories with shared/linked worktrees:
moving a common .git could otherwise break an external checkout whose separate
index/branch is outside this finite adoption graph. Real Git worktree registration
must identify only the exact nested checkout; stale/additional registrations
refuse before review. A regression preserves the external checkout’s .git bytes
and usable HEAD. The original parent may remain a normal linked worktree because
its administration is never relocated by this feature.

Independent native follow-up found two further defects, both confirmed. Ordinary
Git worktree registration can create a new branch despite existing current-branch,
HEAD, index and packed-reference locks. Supported children now require absent
common/worktrees metadata before review and consent. Landing atomically creates a
regular-file namespace gate before its final inventory, holds it through metadata
relocation, and removes it using the anchored directory descriptor. Both a real
new-branch registration already paused after initial inventory and detached
registration must fail rather than register an external checkout. Any preexisting
file, directory or symlink refuses; a gate retained after process death requires
manual inspection and keeps reconciliation uncertain. This excludes ordinary Git
registration, not owner-adversarial raw filesystem replacement.

A copied split index is not a self-contained recovery backup: its sharedindex file
can be expired independently. Native review, consent and landing therefore refuse
split indexes before changing the source index or metadata. Real Git split-index
regressions retain and compare exact index and sharedindex bytes.

The first full real-relay workspace run recorded 5,372 passed, one failed and
51 ignored across 172 suites. The failure was confirmed: a landing held exclusive
nested authority while an owner's Stop request tried to read that authority.
Cancellation must not depend on acquiring an admission lock. Stop and Wrap now
retain local-owner, generation, project identity and filesystem authorization,
but skip the nested owner read that fences new work. All new worker/landing
admissions retain the full guard. The original five-case blocked-preview Stop /
elapsed-ceiling regression passed after the fix; a separate native router case
holds exclusive nested authority and admits Stop. Independent inline correction
review returned no further findings.

Two fixture issues were corrected separately: canonical temporary paths must
match the filesystem authorizer, and macOS provides the explicit file-existence
check at `/bin/test`, not `/usr/bin/test`. A larger synthetic run ceiling does
not change production budgets. These are synthetic native turns with real Git,
journal and process/check execution, not live paid-provider evidence.

Meaningful guard falsification removed the explicit first-owner gate, the
worktree registration gate and the pre-status filter guard. Each corresponding
native regression failed. The registration mutant actually admitted the real
external worktree after its initial inventory; restoring source reinstated the
registration refusal. Host mutation classification and both UI uncertainty
paths were independently falsified and restored in focused tests as well.

Final owner-consent audit found another confirmed defect: local owner identity
alone does not distinguish an editor decision from a model-facing service call.
Native nested acceptance and reconciliation now require the editor contribution;
service calls may inspect or prepare a review. First conversion passes explicit
owner admission only from the editor; service landing retains ordinary behavior
after adoption. Model-facing acceptance/reconciliation tool schemas are removed.
A native router regression attempts all three bypasses with the legitimate local
owner identity, verifies unchanged original files/index/metadata, then lands via
a separately reviewed owner-interface request.

Owner-interface correction review used a fresh low-effort inline Codex session
(Claude was unavailable as recorded above). The first cropped artifact accidentally
joined an unrelated dangling async-test attribute to a synchronous test; that
compile finding was rejected against the complete source and successful compilation.
A second artifact was captured during deliberate guard falsification and correctly
reported the temporarily disabled consent guard. It was a mutant, restored before
final verification. The complete restored correction artifact returned no findings.
Both the acceptance-guard mutant and first-conversion-approval mutant admitted the
forbidden operation and made the native regression fail; the restored regression
passes with editor acceptance and a fresh owner-interface landing preview.

## Final verification record

The final full Rust workspace, after both Stop and model-service admission fixes,
passed 5,376 tests with zero failures and 51 explicitly ignored cases across 172
suites. `CADRE_GO_RELAY_BIN` pointed at a freshly built Go relay; live relay cases
were executed rather than opted out. Earlier corrected workspace run: 5,375 pass,
zero failures, 51 ignored; the final run includes the additional model-consent
regression. Original first broad failure and its correction are documented above.

The final Project Coordinator package has 17 passing tests. Full nonclient
TypeScript, real-Postgres Go, ESLint, TypeScript typecheck, workspace build and
Go lint passed in this worktree. Those checks preceded the last native-only
owner-interface guard; the package tests and 324-file documentation link check
were rerun after its manifest/documentation updates.

The first full client run passed all 8,196 assertions (32 skips) but exited nonzero
with a late jsdom WebSocket opening rejection attributed to folder-vetting teardown.
That test disconnected its engine without disposing its reconnecting controller.
It now disposes subscriptions before disconnecting; focused native-daemon test and
fresh independent correction review passed. The second full client run passed all
563 files / 8,196 assertions / 32 skips, with no unhandled errors.

The first focused browser run passed two cases and failed the new consent flow.
This was a real integration defect: plugin frames intentionally use a sandbox
without modal permission, so `window.confirm` never admitted nested acceptance.
Nested acceptance and recovery now use explicit in-frame checkbox assertions plus
the existing host confirmation; the sandbox is unchanged. Package tests cover
unchecked refusal and checked exact-snapshot/recovery requests, and pass all 17
cases. Fresh inline correction review returned no findings. The browser regression
is retained and uses actual sandboxed frames and host confirmation.

After the checkbox correction, full workspace build, TypeScript typecheck, ESLint,
324-file documentation links and all 17 plugin tests passed again. Typecheck first
caught the optional `Controller.dispose` interface; teardown now uses optional
invocation, matching the actual controller's disposer and other daemon tests.
The final full client run passed 563 files / 8,196 assertions / 32 skips with no
unhandled errors. It requested `--maxWorkers=2 --pool=forks`, but process inspection
showed roughly 15 Vitest fork children: that command did not enforce the intended
cap. It was run in the exclusive client/browser lane; future capped runs should use
`--poolOptions.forks.maxForks=2 --poolOptions.forks.minForks=1`.

The corrected focused Chromium suite passed all three cases. Review, accepted,
accepted-narrow and normal dark/light screenshots were opened and inspected.
The nested test maximizes the editor pane, checks the unchecked consent button,
checks its owner assertion and goes through Cadre's real host confirmation.
Native process/Git validation used the immutable final CLI with SHA-256
`d39fb13c11917b5831da31aa19f890cc24b987642b962ca8e2060618e455aefb`;
full Rust and Tauri formatting/all-target/all-feature clippy passed as well.

Final standard Chromium completed with 1,135 passed and five explicitly skipped
cases, zero failures (four workers, 11.5 minutes). Isolated timing ran separately
with one worker after native/browser work paused: one passed, 10.9 ms per title
frame against a 30 ms ceiling. Exact final ESLint and 324-file documentation links
passed again before timing. No live paid-provider, production-account, registry
publication, packaged-app or protected-workspace result is claimed. Local runtime
validation was on macOS; Linux execution is left to the draft PR's CI.

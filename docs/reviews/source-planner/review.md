# Source upload planner review and validation

## Review route and triage

The implementer reviewed the design and finished code first. Claude inline review was
unavailable within the bounded attempt; independent fresh Codex sessions reviewed pasted
native planning, integration and final UI artifacts. They ran no commands or tests. Reviews
were split so each received the relevant callers and regressions.

Confirmed and fixed:

- Saturating totals could subtract away an actual overflow. Planning uses u128 accounting
  before comparing actual source, carry and recipe limits.
- Case aliases of generated and cloud-held paths could be treated as expendable references.
  Protected comparisons are case insensitive, including output and hidden paths.
- A same-size edit during snapshot could escape length-only checks. Descriptor-rooted reads
  compare identity and change stamps before/after reading and reopen the path at completion.
- A same-size edit after consent could keep the old selection. Durable version tuples align
  with selected files and are revalidated on consent and before snapshot; a changed tuple
  requires renewed review. The review avoids a second duplicated inventory/path list.
- Late confirmation could render an obsolete operation before the event handler checked it.
  The request checks project, operation and plan revision before rendering; the handler also
  checks project/environment/operation/revision before resume. Duplicate clicks are disabled.
- Accepted consent followed by a failed resume had no retry control. Confirmed plans now
  enable resume, and retry resumes that already accepted operation directly. Native validation
  still checks the accepted plan and file stamps.
- The new consent control missed environment, connection and Help-migration restrictions.
  It now uses the same restrictions as the existing task controls.

Rejected with source evidence: the reviewer identified weak non-Unix file identity. The
workflow is gated by `LOCAL_MAC_REQUIRED` in gear_zero_sync/mod.rs; its supported macOS path
uses no-follow descriptor opens and Unix device/inode/mtime/ctime/mode stamps. This change does
not add support for another operating system. The limitation is documented.

The final complete UI review and the smaller accepted-retry follow-up both returned no
additional visible defects. This only describes the text supplied to those reviewers.

## Validation

Focused native gear_zero_sync tests: 190 passed, zero failed, 20 ignored. Disabling persistent
version checks and cloud-held reference protection produced four expected failures; restoring
them returned the same 190/0/20 result. A first compile attempt reused a newer shared-target
protocol artifact from another branch and failed with missing fields; touching this tree's
workspace entrypoints rebuilt its actual dependencies. The subsequent tests and fresh CLI
build passed. No Rust edits followed that CLI build.

Sync plugin: 126 passed. Disabling the new retry and environment/help/disconnection guards
produced four failures; restoring them passed all four. Disabling the stale confirmation
pre-render check produced two failures; restoring it passed all focused context cases.
Removing the new source-plan rendering produced two expected failures before restoration.
Help plugin previously passed 27/27. Both plugin packages are rebuilt for browser evidence.

Final TypeScript typecheck, full ESLint and documentation links pass. Focused browser checks
pass 3/3, including exact revision consent then resume, required blockers and an escaped
180-character reference path in a 360px pane. Removing the inherited preformatted-text
wrapping made the narrow assertion fail; restoring it passes 3/3. Extra source-plan wrapping
CSS was unnecessary and removed. The [wide](wide.png) and [narrow](narrow.png) renders were
inspected. Own production client output was built before the broad browser run.

Repository-wide `pnpm test` passes with real local Postgres: all preceding TS/plugin/Go
packages pass, followed by 557 client files with 8,130 passed and 32 skipped tests. Go
formatting/staticcheck also pass.

Full Chromium with this worktree's production output and exact native CLI reported 1,126
passed, four failed, five skipped and one serial successor not run. The three planner cases
passed. Two existing tab-header double-click cases timed out; existing plugin restore and
scene-read cases failed during dynamic imports (duplicate editor serializer / missing file
system fixture). All 11 cases across those three whole files passed in a one-worker retry.
That retry does not establish the original failures' cause, and the full run is not recorded
as green. Failure traces were retained before the retry.

After removing the redundant CSS, the production client was rebuilt and all production
app-boot/CSP checks passed: 32 passed, one skipped. The isolated timing project passed 1/1
at 11.6ms per title frame against its 30ms ceiling.

Full Rust workspace passes with a freshly built real Go relay: 5,245 passed, zero failed,
50 ignored across 171 test targets. Workspace and Tauri formatting checks and all-target,
all-feature Clippy with warnings denied pass. The exact CLI was rebuilt after these checks;
no Rust changes followed. Own plugin dependencies were restored after the serialized run.
Tests use local/fake service responses and do not establish production Gear Zero writes or
real phone behavior.

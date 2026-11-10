# Integration review, November 9, 2026

The complete implementation and tests were self-reviewed, followed by fresh
Codex CLI inline review sessions using the same-harness fallback. Reviewers
could inspect only the supplied sources and did not run commands or tests.

Three findings were confirmed and fixed:

- Original starter filenames were incorrectly required forever. A completed
  creation writes its manifest last; later development may replace template
  filenames while preserving that stable identity. Opens now check the manifest
  identity without requiring the original template files indefinitely.
- A long directory basename was validated before reading its valid manifest
  title. Existing manifest and retained display titles now take precedence;
  derived adoption fallback titles are bounded only when no manifest exists.
- Stored adjacent entries did not match the displayed order across pinned,
  unlisted or filtered games. Moves now swap neighbors in the same visible pin
  group and search results. Frame controls send the search and disable edges.

Six host regression cases failed against the original behavior (24 passed,
6 failed), then the corrected host/controller suites passed 33 cases. The
plugin's new move-control test failed with the original controls and passed
after restoration; all 10 model/view cases passed. The schema was regenerated
from Zod: 644 definitions and 697 Rust types. All 594 protocol cases and Go
conformance passed after integration.

The follow-up found the three fixes complete and raised one additional concern:
engine validation with empty candidates or an omitted fallback engine. This was
rejected as a current workflow defect after checking its callers. The native
`game_inspect::scan_with_file_type` initializes candidates with the selected
root before adding children. `LibraryView` supplies an engine for every starter,
adoption and Open request. The proposed input is permitted by the broad wire
schema but is not produced by the current scanner or frame. This conclusion
does not establish compatibility with a future emitter that changes those
invariants. The existing validation remains in place.

No credentials, model inference or Godot gameplay were used in these checks.
The original author evidence remains separate in the adjacent review records;
broader integration results are recorded in the PR description.

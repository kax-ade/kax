# Independent review and triage

Route: fresh Codex CLI context with all changed implementation supplied inline; Claude alias was unavailable (`claude-sonnet-5`). Reviewer ran no commands/tests and saw only supplied text. Initial review found seven specific issues, all confirmed:

1. Chrome launch/EOF race: cleanup now retains one promise awaiting launch and browser shutdown; native grace covers bounded launch/close. Portable lifecycle test asserts admission cleanup cannot finish early.
2. Truncated receipt enumeration: read all recognized receipts under a 4096-entry fail-safe before source cleanup. Recovery test adds 70 interrupted-write names beside a live receipt.
3. Crash source/frame leftovers: helper reads the already-retained active source, drops temporary Capture before launch, and cleans its small source/config directory after browser shutdown. Orphan PNGs are reclaimed against complete receipt references. Existing preview capture temporary lifecycle remains outside retained-source accounting.
4. Git stat false positives: refresh index before diff-index. Test rewrites identical bytes before verifying, then changes bytes and expects rejection.
5. Cross-daemon status: native kernel liveness is authoritative; a foreign-daemon cancellation fails explicitly instead of silently succeeding.
6. TMPDIR-dependent admission: owner lock directory is fixed under `/private/tmp`, shared across differently configured daemons.
7. Old receipt PNG: reset image and frame id when current receipt changes; regression test starts a frameless check after displaying another receipt.

No findings rejected. The author's additional review added owner-id binding to report/frame/status reads and found the native integration PNG dimensions issue described in validation. Follow-up independent review found two more confirmed issues: Git skip-worktree flags bypassed verification, and cancellation could cross chat scope. Cancellation now compares the full native scope before signaling; a regression checks all four scope fields. A third pass demonstrated Git stat-cache spoofing even with refresh/flags checks. Verification now fingerprints every tracked file with native SHA-256 and execute mode before/after execution through pinned no-follow directory handles, independent of Git's index/config/filters/fsmonitor. Git replacement refs are disabled. A regression reproduces a Git-clean same-size/restored-mtime tamper and verifies native rejection.

Final independent review of the complete fingerprint implementation found no concrete defects within the stated endpoint-provenance scope. This is static review only and does not establish execution causality against arbitrary owner code; scripts already execute with owner access. All ten findings were confirmed, fixed and retained here; none were silently discarded.


Screenshot correction review confirmed that changing page scale during each capture would alter the experiment. Scale normalization is now applied once after navigation and before the untouched opening phase. Actual Chrome minimal-page probing measured 844×389 before normalization and 844×390 afterward. The native lifecycle regression remains pending its final rerun; safe validation rejected both earlier attempts.

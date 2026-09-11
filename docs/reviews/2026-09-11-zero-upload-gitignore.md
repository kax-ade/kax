# Zero upload gitignore admission — 2026-09-11

Sync and Help version 0.2.1 require a root `.gitignore` with a positive exclusion entry before new upload enumeration, snapshotting or Help builds. Git still evaluates the rules in an isolated repository; the user's project need not be a Git repository. Admission never creates or edits the user's rules; the existing explicit scope-resolution workflow is unchanged. Inspect/configure replies expose `uploadBlocker`, and a successful explicit recheck clears the upload restriction. Pull, download, task queries and local recovery retain their existing behavior.

The shared transfer path verifies the frozen rules, confirmed exclusion scope and complete source manifest (paths, hashes, sizes and modes). It repeats this check before completing an import still in `uploading`. Invalid unfinished legacy tasks must be cancelled and recreated, even if the working project was repaired afterwards. Cloud tasks already queued, committing or ready remain readable and recoverable. Playable/reference assets retain independent manifests. This change adds no cloud API or migration; daemon and both plugin packages ship together.

## Independent review and triage

Self-review preceded the independent pass. Claude Code CLI returned no result after more than 11 minutes and was terminated. A fresh Codex CLI context reviewed the pasted diff and relevant caller implementations without tools, as permitted by AGENTS.md. Four findings were confirmed and fixed:

1. Ordinary frozen file hashes could escape the completion retry check. The common validator now compares the existing scoped scanner's complete result with the source manifest before transfers and `/complete`.
2. `excludedPaths` was unchecked. The validator now checks its shape, safe unique paths, Git exclusion results and equality with the durable confirmed scope when present.
3. Invalid cloud/manual rule choices could enumerate previously excluded files before final confirmation. Invalid upload scopes now retain an editable review state without discovering re-entering rules or scanning paths; final confirmation still returns the specific blocker. The crash-recovery comparison is also gated.
4. A prepared Help retry could copy/build a damaged frozen tree before validating its rules. The frozen root file and effective rules are now checked before build-work copying or building, with a cancel-and-restart instruction.

A fifth suggestion asked admission to prove that patterns such as a dangling escape or repeated slash can match a valid future project path. This was not adopted: the approved contract does not require a match, and adds no new Git-pattern satisfiability parser. Actual exclusion behavior remains Git's. A separate fresh Codex follow-up reviewed the four fixes and the UI blocker changes and reported no concrete defects. Both independent reviews were text-only and ran no tests.

## Validation

- Both plugin packages: 63 tests passed. Client typecheck and production build passed. The four new Sync/Help iframe cases passed at 720 and 390 pixels; all four screenshots were visually inspected. Normal Sync/Help/delivery screenshot capture passed all three cases.
- All 93 Zero Sync/Help daemon cases passed, with four default ignored packaging cases, both in the focused run and in the full local workspace. The new upload-admission test failed with `PROJECT_FILE_TOO_LARGE` instead of `GITIGNORE_REQUIRED` when the root gate was temporarily removed, then passed after restoration. Review regressions also failed before their fixes and passed afterwards. Repairing the root file allows both entry points to continue to scope review while the excluded oversized file stays local and outside the source list.
- Complete local Rust workspace with the real Go relay finished after approximately 75 minutes: **3,602 passed, 7 failed, 34 ignored**, including doctests. One failure was a temporary port collision in `cadre-relay-client/tests/live_relay.rs`; the same compiled harness then passed all 18 cases with `--test-threads=1`. Three cases failed to read macOS user/admin/system trust settings (`NoTrustAnchors`, OS error -36), and three HTTPS cases timed out. The native trust-store failure reproduced in an isolated retry. These untouched TLS/HTTP paths were not relaxed. The original full invocation was not green.
- New executable startup was unusually slow on this host, before the Rust harness itself (`_dyld_start`). An optional parallel `--list` probe was stopped when it did not resolve the delay; it executed no tests and is not counted as validation. The full workspace command was allowed to finish; no CI substitution was needed to complete the requested local run.
- The first `pnpm test` reached the complete client suite and stopped on the untouched transcript converter's timing-ratio assertion (12.47 versus limit 12). Its isolated retry passed both tests. A later no-bail full workspace run completed: **10 packages passed, 2 untouched UI Studio packages failed** (10 editor cases, chiefly timeouts, plus the fake-Godot service case). The client passed **4,977 tests with 29 skipped**, including the performance assertion. Go and the remaining packages passed. The fake-Godot service failure also reproduced in the primary checkout. There was no entirely green local TS/Go invocation.
- The first full GUI attempt lacked the production `dist` prerequisite and returned 404 in five app-entry cases. It was interrupted, the client was built, and the complete suite restarted. The prepared run finished with **519 passed, 1 failed, 2 skipped**. Its only failure was the untouched UI Studio panel opener, which passed isolated retry. The original complete invocation was not green.

## CI on implementation commit b501888f

[CI run 34556671275](https://github.com/AlayaGear/gear-cadre/actions/runs/34556671275) completed successfully on `b501888f619f31940ae60d0cea23ce57ef17ef22`:

- Linux Rust: 3,584 passed, 34 default ignored cases.
- Node build/typecheck/workspace tests passed, including the full client suite: 4,977 passed, 29 skipped.
- Full GUI: 520 passed, 2 skipped.
- Database-backed Go, relay wire conformance, the real daemon build and generated repository-instruction checks passed.
- Windows Rust is skipped by the repository's normal PR configuration; it is not counted as a pass.

The follow-up commit only finalizes this validation record. GUI business replies use scenario fixtures; native admission/transfer tests use real temporary files and controlled HTTP replies. No online Staging/Production upload, order delivery or installed-app release is claimed.

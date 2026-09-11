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

- Focused daemon suite: 93 passed, 4 ignored. The upload-admission test failed with `PROJECT_FILE_TOO_LARGE` instead of `GITIGNORE_REQUIRED` when the root gate was temporarily removed, then passed after restoration. Review regressions also failed before their fixes and passed afterwards.
- Both plugin packages: 63 tests passed, including blocked upload, successful recheck, failed recheck and cancellation without a cloud job. Client typecheck and production build passed.
- The four new real-iframe GUI cases passed for Sync/Help at 720 and 390 pixels. All four screenshots were visually checked. The normal Sync/Help/delivery screenshot command also passed all three cases.
- First `pnpm test` stopped on a timing-ratio assertion in the untouched transcript converter (12.47 versus limit 12); 4,976 client tests passed, one failed and 29 skipped. Its isolated retry passed both tests. The next complete attempt stopped earlier on UI Studio's fake-Godot detection test; that same test failed in an isolated run and in the unchanged primary checkout. A no-bail run is collecting the complete workspace results.
- The first full GUI invocation lacked the production `dist` prerequisite: five app-entry cases returned 404. It was interrupted, the client was built, and the complete suite restarted. Those app-entry cases passed on the prepared run.
- Full Rust workspace, the no-bail TS/Go run and the prepared full GUI run are still running at this draft checkpoint. macOS startup delay precedes the Rust test harness itself (`_dyld_start`); parallel `--list` calls execute no tests and are not counted as test results.

GUI business replies use scenario fixtures. Native admission/transfer tests use real temporary files and controlled HTTP replies. No online Staging/Production upload, order delivery or installed-app release is claimed.

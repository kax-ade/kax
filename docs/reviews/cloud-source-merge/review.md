# Cloud source merge review

Author review inspected the three-tree merge, typed values, journalled writes,
rule application/removal, retained basis, lifecycle/account admission and UI consent.
It found and fixed: incomplete completion metadata after crashes, missing strict
source-limit refusal, rule-file deletion/reinterpretation, mode-only changes and
remote deletion against a local file-to-directory replacement.

Claude inline review timed out after 65 seconds without findings. The fallback
was three fresh Codex CLI sessions, with artifacts pasted inline and commands/file
access forbidden: lifecycle/router/scanner plus tests; file/value algorithms;
and plugin UI/contract/types/tests. These are text-only reviews, with no test or
uncited caller inspection by the reviewer.

- Lifecycle: no concrete defects visible in supplied material.
- UI: no concrete defects visible in supplied material.
- Algorithm: confirmed P2, a local case-only rename was silently reverted when
  cloud kept the base spelling. Preserve the independently changed local spelling,
  cover cloud-only and conflicting case changes, and verify explicit conflict
  selection uses each snapshot's actual spelling. All 18 focused native cases
  passed after the fix, including both spelling/content combinations.
- Follow-up algorithm review: confirmed P2, cloud directory deletion against a
  local replacement file did not request a structural choice. The original
  `cloud-update.ts` treats `lstat`'s `ENOTDIR` as `OTHER`, and `stepFor` reports
  this as blocked. Add the corresponding ancestor check and regression; also
  retain local-only replacements when the cloud tree is unchanged. The regression
  failed against the old algorithm and now passes with the fix.
- Structural follow-up review found two concrete edge cases in that new check:
  identical local/cloud replacement files must not conflict, and cloud-deleted
  references must keep local replacements without a conflict. Both findings are
  confirmed. The ancestor check now compares bytes/mode, and reference deletion
  is exempt in both structural replacement directions. Dedicated regressions
  both failed by assertions with their guards removed, then passed restored.
  Final focused native verification: 21 passed, zero failures. A fresh follow-up
  review found no concrete remaining defect in the pasted structural fix.

The two browser cases drove the bundled plugin frame through prepare, cancel,
apply and undo using the named in-memory daemon fixture. Both screenshots were
visually inspected at 1280 and 720 pixels: the review, literal filenames and
undo control fit without horizontal overflow. These browser cases check the
frame/host contract; the Rust cases exercise native merge and write behavior.

Final plugin verification: 116 passed, zero failures. Repository typecheck,
ESLint, Go lint, workspace/Tauri formatting, documentation links and notices
checks passed. The Go suite passed against a real local Postgres database.
Production frontend build and the two initial focused browser cases passed.

Plugin companion: [plugins #58](https://github.com/DASHUIBOJI/gear-cadre-plugins/pull/58),
exact commit `1fa3a8826c6f1fe5ba948c90b1c74c5566340cc9`, stacked on plugin #55.


Full pnpm verification exited zero, including the real-Postgres Go suite and
client 8,129 passed / 32 skipped across 557 files. Its first invocation stopped
before tests because an explicit maximum of four conflicted with Vitest's default
minimum; minimum one / maximum four corrected that runner setup.

The first full Rust attempt was interrupted by disk exhaustion. Removing only
old generated linker scratch objects recovered space; source, retained binaries
and evidence were preserved. The next complete run found one console-convention
failure: the new Git subprocess lacked Windows `CREATE_NO_WINDOW`. Added the
existing Tokio command flag behind `cfg(windows)`. The final complete real-relay
workspace run passed 5,230 tests, zero failed, 50 ignored across 171 suites.
Windows runtime behavior was not exercised on this Mac. A fresh inline Codex
follow-up found no concrete defect in the flag change.

The broad browser run had 1,125 passed, three failed, five skipped and one timing
case not run. Two failures were caused by the new hidden merge disclosure sharing
the pull-result label. Gave merge its own translated “View merge files” label;
the existing Chinese pull-result tests remain unchanged. A third failure selected
the wrong transcript round marker. The entire three affected files then passed
16/16, including both merge cases, both completion cases and every transcript
round case; no transcript source was changed. Timing separately passed at
10.2 ms/title frame against a 30 ms ceiling. The failed broad run is retained;
these focused reruns do not establish a clean broad run. Updated 1280/720 merge
and narrow pull-result screenshots were visually inspected. Claude timed out on
the small label follow-up; a fresh inline Codex fallback found no concrete defect.

One concurrent plugin rerun had 115 passes and an English custom-cover assertion
failure. The complete plugin suite passed 116/116 with test-file concurrency one,
without changing cover behavior. A timing invocation missing the environment
for the prebuilt daemon was stopped during setup; the correctly configured
invocation above reconstructed the incomplete loader build and passed.

Final CLI: `/tmp/cadre-cloud-merge-tests`, SHA-256
`f8199c47bb3ff5b35f1dafafae61d6a99ef283ac609235d68d53d1c942cd1c6d`.
No Rust source was newer than the copied binary. Browser interactions use the
explicit fixture; production Gear Zero API writes remain untested.

Final workspace and Tauri all-target/all-feature Clippy, both formatting floors,
ESLint and documentation links passed. Clippy's Cargo freshness scan initially
walked generated plugin dependency trees; their directories were temporarily held
outside the watched plugin root and all 15 were restored afterward. No source or
embedded helper was removed. Tauri emitted the existing empty-sidecar packaging
warning; these checks do not certify a packaged desktop bundle.

A fresh inline Codex review of this final validation note found no concrete
overclaim or inconsistency against the supplied terminal evidence.

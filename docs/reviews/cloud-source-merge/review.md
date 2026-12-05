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

Validation and final artifact hashes are recorded after the final checks.

Final plugin verification: 116 passed, zero failures. Repository typecheck,
ESLint, Go lint, workspace/Tauri formatting, documentation links and notices
checks passed. The Go suite passed against a real local Postgres database.
Production frontend build and the two focused browser cases passed. Full
workspace native/Clippy, full pnpm and broad browser results follow below.

Plugin companion: [plugins #58](https://github.com/DASHUIBOJI/gear-cadre-plugins/pull/58),
exact commit `b8e33d701b2d264263801a89fa5bae9693c152ed`, stacked on plugin #55.

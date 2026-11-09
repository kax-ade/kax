# Slim export review and validation

## Independent review

The implementer reviewed the design and implementation first. Claude inline review attempts
(design and finished artifact) both timed out after 60 seconds without findings. An initial
large fresh Codex inline review timed out after 120 seconds. Two smaller fresh Codex reviews
at low reasoning effort completed and returned concrete findings. Reviewers received pasted
code only and ran no tests. A follow-up reviewed the fixes and UI, then another dependency fix. A final integration pass
covered the router/capture diff, Cargo changes, plugin UI/contract and browser assertions;
it returned no additional visible defects.

Findings and triage:

- Confirmed: dynamically built directory names could omit reachable files. Built extension
  matches now include descendants of the named folder, with a regression.
- Confirmed: interior `..` components were deleted instead of resolved. Normalization now
  uses a parent-component stack, with a regression.
- Confirmed: JavaScript Unicode brace escapes could lose characters. Uncertain Unicode/CSS
  escapes and entities retain complete fonts and media, with a regression.
- Rejected as an unbounded-path defect: the existing capture already caps paths at 512 bytes
  and depth at 32 components. Nevertheless suffix matching now uses borrowed substrings.
- Confirmed: image decoder allocation limits did not cover Lanczos resize workspace. The
  transformation now estimates decoded 16-bit RGBA and float resize buffers before decoding,
  preserving the model above a 384 MiB workspace budget.
- Confirmed: multiple compressed pictures could accumulate excessive work or delay
  cancellation. One archive shares a 64-million-pixel budget, with cancellation checked
  between pictures and after decoding. A single codec/resample call remains synchronous;
  cancellation takes effect at its next boundary. Budget/cancellation regressions preserve
  original bytes.
- Confirmed by follow-up: retained models could lose external texture dependencies. Bounded
  GLB JSON metadata and OBJ/MTL/DAE/SVG text now contribute names. FBX/Blend and opaque packs
  retain all media. An archive regression keeps GLB and OBJ/MTL external textures while still
  excluding unrelated media. A second follow-up identified unquoted MTL/COLLADA paths with
  spaces; explicit dependency-field scans now retain them, covered directly and in the archive.
- Rejected: the final reviewer suggested MTL files would be pruned because `media()` excludes
  `mtl`. Those files are therefore never candidates for removal and are always retained. The
  archive dependency regression includes and reads the MTL file's texture reference.

## Validation

Initial mutation: replacing the slim transformation with an identity operation made the
absent-reference archive assertion fail; restoring it made the focused suite pass. The plugin
view test failed before the slim choice existed and passed afterwards (4/4).

Client TypeScript, targeted ESLint and the 325-file documentation-link check pass. The final
focused native run passes 31/31. Disabling font permissions, image work budget, dynamic-folder
descendants and spaced dependency parsing together produced five expected failures; restoring
all four guards passes 31/31 again. Focused browser checks pass 4/4 (existing save/consent plus dark, light and narrow views).
The narrow regression was falsified by removing wrapping: its body grew to 633px against a
341px limit; restoring the CSS passes. The [dark](dark.png), [light](light.png) and
[narrow](narrow.png) renders were inspected. Cadred library/tests Clippy with warnings denied,
all TypeScript ESLint, Go gofmt/staticcheck and third-party notices pass. Full workspace Rust tests pass: 5,273 passed, zero failed, 50 ignored across 171 reported
suites, with a freshly built Go relay configured (no live-relay opt-out). Workspace and Tauri
format checks and both all-target/all-feature Clippy checks with warnings denied pass. A fresh
CLI build also passes. Broad browser evidence is recorded below. Browser scenario values are explicit native doubles and do not prove production
API behavior, physical-phone performance or a real Godot pack's optimized runtime fidelity.


The repository-wide `pnpm test` used real local Postgres: all preceding packages and Go
packages passed; the final client package reported 8,229 passes, 32 skips and one failure in
unchanged `convert.perf.test.ts` (26.65 ratio versus a 24 limit). Its isolated retry passed
2/2. The recursive log includes the web package, so it was not dropped by the final failure.
This is not recorded as an entirely green full run.

The final Chromium run used this worktree's actual production client output, its exact native
CLI and normal global setup: 1,128 passed, five skipped, one Git-panel row timeout and two
serial successors not run. All three slim cases passed inside it. A one-worker full Git-panel
retry reported 13 passed, another row timeout and three serial successors not run; its memory
low-water mark was 3,347 MiB, so resource contention alone is not an established explanation.
Replacing both changed scenario modules with their exact parent versions reproduced the same
Claude commit-row timeout. The original modified bytes were restored afterwards. The failure
is therefore reproducible without the scenario changes; its underlying cause remains open.
The separate timing project passed 1/1 (9.9 ms/title frame, 30 ms ceiling).

An earlier broad attempt lacked this worktree's production output and was stopped at
473 passes, 11 failures, four interrupted and 647 not run; ten failures were production 404s.
Building the actual production output fixed that setup, and production-entry/CSP focused
checks passed 32 with one skip. A concurrent ENOSPC then killed the dev server and produced
four connection failures; after disk recovery the four focused export checks passed. These
setup failures and the earlier unchanged timing failures are retained in the local logs;
they are not treated as passing product tests.

The final native run initially spent 7m28s in Cargo freshness traversal for workspace Clippy.
A sample showed recursive mtime checks, and open paths led through stale shared-target build
script watches into another worktree's frontend dependencies. The owner temporarily held its
plugin node_modules while this worktree held its own 17 top-level plugin node_modules; no
source or cache was changed. All 17 local dependency directories were restored after the
sequential checks, and the native lease was handed off. This was setup overhead, not a test
failure or a reason to omit lint.

## CFF corruption repair follow-up

Real CJK/Godot testing in the font-build follow-up exposed that Skera 0.9 drops
unrecognized CFF/CFF2 tables while leaving cmap entries. Slim exports using CFF
fonts could therefore contain missing outlines. The helper now rejects both outline
tables before subsetting, so the existing caller retains the original bytes and logs
the unsupported reason. No partial table assembly is used. A pinned real CFF fixture
and a synthetic CFF2-tag early-guard test cover the repair; the latter is not CFF2
conformance evidence. Only supported TrueType outlines are eligible for shrinking.

The implementer reviewed the small helper/caller diff; an independent fresh Codex
agent reviewed the exact pasted helper, caller and diff and found no concrete defect.
This was an inline review without compiler/runtime access. Disabling the identical CFF
rejection in the child helper made the actual-CFF guard and byte-exact/report regressions
fail; restoration passes. The repaired parent passes 32 focused exporter tests and a full
workspace run of 5,274 passed, zero failed, 50 ignored across 171 targets with a fresh actual
Go relay. Workspace/Tauri formatting and all-target/all-feature Clippy with warnings denied,
notices, documentation links (327 files) and a fresh exact CLI build pass.

A dependency-verification invocation recreated the parent's held plugin node_modules;
all checks completed, but the wrapper's final rename correctly refused an existing
directory. The recreated dependencies were moved aside, and all 17 original owned
module directories were restored and verified. No source edits or another worktree's
dependencies were touched. This cleanup exception is distinct from the ten successful
native/build steps.

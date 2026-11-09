# FBX intake validation

Recorded 2026-11-09. Core baseline is `035a8837c4d62006b0a120a07ca7c99145e14bc8`
(action-thumbnail cards); plugin baseline is `05e3160ed6c63e330ebb8fae2b97b91a8139efe3`.
Implementation is independent of the behavioral reference at Gear Zero checkpoint
`39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`. No provider account, paid operation,
Gear Zero production-backend call, plugin registry publication, OAuth change or protected-workspace
implementation was used.

## Completed checks

- Game Design: 179/179; 3D Asset Studio: 56/56. Final plugin run follows the frozen
  scanner correction. Scanner-only coverage is 19/19, with its own mutation evidence.
- Actual Node service IPC: 6/6, including import/history and refusing a spoofed payload
  write bit when the authoritative outer request has `can_write:false`.
- Host bridges: combined 42/42 before the case correction; final PBR bridge 42/42
  includes six observed-red case-alias regressions, binary hashes, write/confirmation
  policy and retained-output hashing for accepted leading slash/backslash/dot/case spellings.
- Complete nonclient TypeScript/plugin suite exited zero. The Go full suite ran against
  real local Postgres with `GOFLAGS=-count=1` and exited zero; object-store integration
  remains opt-in and is not claimed here. Go lint and repository ESLint exited zero.
- Final production client build exited zero (53.68 seconds total; 15.10 seconds Vite), including client
  TypeScript and all plugin packages. Strict standalone typing of the new Playwright
  test exited zero with the registry's exact existing ambient declaration supplied.

The final complete client run after the case-alias and worker-lifetime corrections
passed: **8,267 passing, 33 skipped, 569 files**, exit zero, 204.66 seconds using
explicitly capped two fork workers, with no unhandled errors. Final repository
ESLint exited zero in 14.66 seconds. The worker's focused lifecycle/public-build
suite is 18/18, with an observed-red early-revocation mutant before restoration.
See [case-alias evidence](./case-alias-review.md) and
[worker lifetime evidence](./worker-lifetime-review.md).

Earlier actual-plugin runs failed when the emitted inline worker was a module
worker: opaque-origin module loading refused its Blob URL. Classic IIFE packaging
corrected that, but the subsequent **actual production bundle under shipped CSP**
passed Chromium 3/3 and failed WebKit 3/3 because Vite's inline wrapper revoked the
worker Blob URL too early. A diagnostic holding only constructed worker URLs made
the same actual built WebKit case pass; smaller standalone probes did not reproduce.
The product now bundles worker source through Vite's public build API and owns the
Blob URL until termination. Original failures and diagnosis remain preserved.
The corrected actual production bundle under the unchanged shipped CSP passed **6/6**
(three Chromium, three WebKit) in 24.6 seconds, 26.25 seconds including setup.
This covers embedded/sibling textures, dark/light themes and 1,280/1,920-pixel
viewports, conversion, confirmation-gated import, exact output hash and actual
advancing offline playback. The full Chromium regression suite then passed **1,150 tests, five skipped**,
exit zero in 704.04 seconds (four workers; local retries zero). The separate quiet timing case passed **1/1**, measuring **10.7 ms per title
frame against a 30 ms ceiling** (23.61 seconds including setup). No other task
browser, Vitest, Cargo, build or review subprocess ran during that measurement.

The author visually inspected final built WebKit captures for
[light intake](./built-webkit-intake-light.png),
[narrow dark intake](./built-webkit-intake-narrow.png),
[light action playback](./built-webkit-action-light.png) and
[narrow dark action playback](./built-webkit-action-narrow.png).
The inspected views show the preview/import controls, model and playback controls
within their panes; narrow layout places the studio above chat. This is visual
inspection of those captures, not an automated layout or FBX fidelity assertion.

The companion plugin implementation is committed at
`8b8ae478ba5ac0b20e2d2b3b5c13a51b21587b69`. The actual post-commit version
check against `05e3160ed6c63e330ebb8fae2b97b91a8139efe3` reports **two changed
packages, both with raised versions** (Game Design 0.6.0; 3D Asset Studio 0.4.0).
The earlier zero-changed check before commit was not meaningful version evidence.

## Native evidence reused from the exact source

There are no changes under `crates/` or `packages/client/src-tauri` relative to the
baseline, and no untracked source in those paths. Native embedded helper inputs
`plugins/3d-previewer/scene-assets.gd` and `blender-tools.py`, and the provider schema
inputs, are unchanged. The baseline's actual-relay Rust workspace evidence is
**5,233 passing, zero failures, 51 ignored**, plus complete workspace/Tauri
rustfmt/Clippy checks. This is reused evidence for identical native source, not a
claim that the workspace was rerun for this TypeScript/plugin change.

GUI daemon-backed tests use a fresh task-local copy `/tmp/cadre-fbx-tests-cli` of the
exact validated baseline CLI. Its SHA-256 is
`071685c74ca02176c051e2f72218f8a8bc0971de7c4d0fdd8f2f859bfb7db85f`.
The original hash, exact source comparison and source-recency comparison were checked
before reuse. The unrelated interactive desktop/daemon pair was left running.

## Meaningful failures and review corrections

The following guards were deliberately broken and their intended regressions failed,
then the source was restored and the relevant tests passed: decoded accessor/reference
allocation limits; in-flight image decode sharing; receipt-directory creation capacity;
blocking raw FBX from the main-thread renderer; stale conversion cancellation; actual
retained-output byte verification. The scanner's geometry, Euler and three executable
property mutations are documented in [preflight review](./preflight-review.md).

The [implementation review](./review.md) records all independent findings and triage.
No clean review is presented as proof beyond the supplied inline artifacts. Initial
setup failures (missing standalone ambient type, an incorrect bridge mutation-method
test table, and scanner intermediate edits) were retained in task-local logs and fixed
before the final results. An accidental focused-test Cargo build was allowed to exit;
only its newly created worktree-local target was removed after verifying no owned build
remained. Shared Cargo output and other sessions' daemons were not altered.

## Browser authority scope

`plugin-fbx-intake.spec.ts` drives the actual opaque plugin, worker, public Three
loader/exporter, converted bytes, real service IPC, content-addressed imported file and
existing offline Sword Attack playback. It uses procedural CC0 embedded/sibling-texture
humanoid fixtures and temporary game workspaces. Source and catalogue byte equality,
no import before confirmation, imported-output hash and receipt discovery on
return are asserted. Dark/light themes are asserted; 1,280/1,920-pixel viewports are exercised and captured.
The captures above received separate visual inspection; the test does not assert layout geometry.

The scenario HTTP seam explicitly supplies the service's native-authoritative write bit.
This is an authority double, not end-to-end native authorization proof; bridge policy
and actual service denial are tested separately. The scenario never contacts production.
The receipt explicitly records an **unverified source association** and independently
validated browser output; it does not establish semantic or cryptographic derivation.

[Log identities](./validation-log-identities.json) records hashes of completed task-local
logs. Their contents are not guaranteed to remain after `/tmp` cleanup.

## Final packaging checks

Third-party notices are current; exact public Three 0.185.1 and fflate 0.8.3
licenses are included in their plugin packages. Repository-relative doc-link
checking passed for 345 Markdown files. The final plugin source is clean at
`8b8ae478ba5ac0b20e2d2b3b5c13a51b21587b69`; source hashes for the frozen scanner
and reviewed worker helper/converter still match their evidence records.

The shared interactive desktop/daemon pair was left running and untouched.
No Linux GUI, packaged Tauri, exhaustive Windows path aliases, general FBX
fidelity, paid-provider operation or production account flow is claimed.

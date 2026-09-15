# Sync playable upload screenshot gate — 2026-09-15

## Delivered behavior

Every new personal Sync or Help delivery builds a frozen source snapshot and runs the exact final playable tree before creating a project/import or uploading files. The shared Chrome/Playwright worker waits for a rendered game surface, loading completion and explicit start controls, then decodes and checks a 1280 × 720 PNG. The daemon enforces a 120-second deadline, validates the PNG again, and binds its SHA-256 to the local operation and frozen manifest fingerprint.

The import has exactly one `reference` at `promo/screenshot.png`. Retake captures the same frozen playable and pauses; Retry reuses its valid receipt or captures first. Old source-only requests keep their original manifest; old playable imports are reconciled and, only while cancellable, replaced using a durable journal. Submitting imports are reconciled without creating another version. Existing source overwrite, exclusions, local recovery and compression behavior remain in place.

## Staging acceptance

Two independent **private** projects used copies of the Crystal Vein source. The opt-in `staging_playable_acceptance` runner used the real daemon workflow, HTTP transport, build and Chrome worker; it did not use the screenshot test double. It did not modify the original Production project.

| Scenario | Result |
| --- | --- |
| Normal | 1,075 files uploaded; server returned `ready` and `version_54dd32466355`. |
| Screenshot failure | Intentionally unavailable worker produced a concrete `MODULE_NOT_FOUND` capture error; zero project/import/file requests. Frozen content and configuration remained available. |
| Retake | Restored the worker, captured the same frozen operation, paused at `screenshot-ready`; zero HTTP requests. |
| Retry | Reused that screenshot and operation, uploaded 1,075 files; server returned `ready` and `version_238e9dc653fd`. |

Each game has exactly one version. The version asset joins resolve `promo/screenshot.png` to an image asset and stored PNG. Both upload notices contain `referenceMissing: false` and report the version ready, without the waiting-for-screenshot notice.

| Upload | Private room | Version PNG | SHA-256 | Size |
| --- | --- | --- | --- | --- |
| Normal | [Room](https://zero-staging.alayalab.ai/coop/castle_45adba39ca03?room=game_0915e0daa698) | [Version PNG](https://zero-staging.alayalab.ai/api/castles/castle_45adba39ca03/games/game_0915e0daa698/versions/version_54dd32466355/play/promo/screenshot.png) | `05b31f1bbed800340d12ae142fe7a59ca83d530ddfbae64b885b38e440ac69e1` | 312,497 B |
| Retry | [Room](https://zero-staging.alayalab.ai/coop/castle_80b868a9248b?room=game_82142263c8a3) | [Version PNG](https://zero-staging.alayalab.ai/api/castles/castle_80b868a9248b/games/game_82142263c8a3/versions/version_238e9dc653fd/play/promo/screenshot.png) | `4ad2968a1668c6af31e93507df9ec3a4dd121252c4504f3cdb079f6b8c656bb2` | 312,472 B |

The authenticated browser opened both exact version URLs, decoded 1280 × 720 images and displayed actual gameplay. Independently, the exact GCS objects referenced by the version asset rows were read, fully decoded with CRC validation, and compared byte-for-byte with the frozen operation PNGs. Their hashes also match the stored-file rows and screenshot receipts. Private links require Staging access.

Machine-readable, credential-free [evidence](sync-required-screenshot/staging-evidence.json) records operation IDs, request counts, version/asset joins and image verification. An initial QA attempt used an overlong test title and was rejected before import creation; the final scenarios above were rerun with valid titles.

### Actual screenshots stored by Staging

![Normal upload](sync-required-screenshot/normal.png)

![Successful recovery](sync-required-screenshot/recovery.png)

## GUI acceptance

The product iframe was checked at 390px and 1280px; both recovery actions remain visible and the frozen task can be cancelled after retake. Capture progress is also checked.

![Capture failure, narrow window](sync-required-screenshot/screenshot-failed-390.png)

![Capture progress, wide window](sync-required-screenshot/capturing-1280.png)

![Retake ready, narrow window](sync-required-screenshot/screenshot-ready-390.png)

## Local validation

- `cargo test --workspace --locked --no-fail-fast` with a real Go relay and `RUST_TEST_THREADS=1`: **3,656 passed, zero failed, 50 ignored**. Earlier parallel runs exposed live-relay port collisions; the final complete serial run is green.
- Focused Sync daemon suite: **133 passed**, 20 opt-in tests ignored. This run includes the final cancellation/error-handling follow-up after the complete workspace run. Covers capture failure with zero requests, retake/restart with preserved local edits and configuration, corrupt/stale screenshots, changed snapshots, immutable legacy manifests, lost create/cancel/complete responses, and version receipt checks.
- `pnpm test`: passed across packages and Go; client **5,080 passed, 29 skipped**.
- Client typecheck and production build: passed.
- Full Playwright: **594 passed, 2 skipped**. After the final layered-canvas/deadline changes, all capture/Sync/Web upload specs passed again: **36 passed**, including wide/narrow layouts. The final capture-only suite, including an intentional aborted-resource case, passed **18 tests**.
- Sync plugin final unit suite: **95 passed**.
- Sidecar/plugin packaging (`pack-sidecar.mjs --debug`): passed. The final packaged worker/build smoke run passed **5 tests**: real Chrome capture, capture cancellation/process cleanup, language-read advisory, official Godot Web export, and locked npm build. Sync carries its own Playwright/pngjs dependencies and the shared worker.
- Regression falsification: temporarily bypassed `ensure_screenshot`; the new failure/retake/restart test failed (`SCREENSHOT_REQUIRED` instead of invoking capture and reporting `SCREENSHOT_FAILED`). Restored the gate and reran successfully.

Validation distinguishes the real Staging workflow from the GUI scenario fixtures. macOS Chrome was exercised; no Windows/Linux installed-app runtime claim is made. Recognizable game surfaces and ready signals are required; an unconfirmable custom game surface fails closed with a retryable reason.

## Independent review

The default Claude route returned an explicit quota exhaustion response. Per the repository fallback rule, **Claude Opus 5** performed independent read-only reviews and follow-up reviews using the diff, requirements, server contract, surrounding code and measured validation. No GPT fallback was used. One earlier unresponsive review invocation was stopped without a verdict; it is not counted as a completed review. Reviews cannot establish behavior outside the supplied material; tests and Staging evidence above supply separate verification.

| Finding | Triage and resolution |
| --- | --- |
| Legacy playable retry inaccessible; source-only terminal tasks must keep their previous new-upload route | Fixed: frozen-content state controls retries and configuration locks; terminal source-only tasks retain their previous controls. Positive RPC and GUI regressions cover the distinction. |
| Retake after an interrupted replacement journal silently reuses the repaired image | Fixed: journal repair is durable and an explicit retake still invokes capture. |
| Original create body differs between replacement branches | Fixed: replay the recorded exact request; only legacy manifests without a record omit the former local-only `replaceSource` field consistently. |
| Lost create followed by rejection wedges recovery/cancellation | Fixed: definite first-attempt rejections clear registration, uncertain responses retain it. On replay, only errors emitted after idempotent lookup prove absence. Cancellation resolves unknown jobs before aborting and handles a late registration under the project lock. |
| Legacy replacement repeatedly attempts an absent original import | Fixed: record proven absence and install the repaired manifest/receipt without creating or cancelling an old import. Source conflicts block stale retries and offer cancel then pull. A Retake whose lookup proves absence proceeds immediately, with no second click. |
| Lost-create cancellation after restart does not resume queries; repeated DELETE | Fixed: persist the discovered submitting job and restart its watcher under the project lock. A successful preflight cancellation is not repeated. Tests verify real GET polling resumes and successful cancellation makes exactly two requests. A known-absent import with no worker is queried once; a retained worker record is reconciled again when its in-flight request could have completed, even if its handle has just finished. Late cancellation errors persist the recovered job and an explicit interrupted/error state; submitted races restart in finalizing. |
| Retake races with submission and changes the original screenshot | Fixed: capture to `reference-next`; preserve the original PNG, manifest and receipt until cancellation succeeds. A submitting import keeps those original bytes, discards its proposed replacement journal and only reconciles. Distinct-PNG regressions cover both GET and DELETE races. |
| Layered Canvas HUD, intentional resource abort, late image write | Fixed: drawn game canvases are allowed as layers, aborted requests are ignored, and failed captures await pending file writes before cleaning the candidate output. Unhandled runtime errors still intentionally block. |
| Source-conflict hint survives cancellation | Fixed: cancellation clears `uploadConflict`; direct retry remains blocked until cancel/pull. |
| Transparent HUD, faded loading ancestors, and optional external failures reject real games | Fixed with actual browser regressions. Opaque overlays, local resource failures and runtime errors still block. |
| Final source check test allegedly has no playable file/receipt | Rejected as stated: its helper supplies both. Strengthened it anyway to prove every earlier validation succeeds, then mutate source and call the final commit gate directly. |
| Resume retargeting, cancelled-task retry, new-download bypass, stale state broadcast, screenshot-ready progress text | Rejected against existing backend guards, disabled-button conditions, download pending-operation checks, disk-only state updates and rendered UI evidence. Added legacy-state and positive resume/retake RPC checks; narrowed terminal-phase predicates. |
| Drop registration on every permission failure / `operation_reused` after a lost create | Rejected: access checks run before idempotent lookup and an ID collision explicitly implies another request. Such errors cannot prove an original submitted import is absent. Preserve recovery and require access restoration. |
| Reserved promo path excluded from playable resources | Intentional contract requirement: exactly one fresh reference owns `promo/screenshot.png`. Source stays intact; a runtime dependency on the reserved old image fails visibly before upload and must use another asset path. |

Final Claude Opus 5 follow-up: **no defect visible in the reviewed fix**. All confirmed findings were fixed and re-reviewed; the source-based rejections above remain explicit. One accepted minor cost is an extra idempotent lookup when a completed worker record is retained, because its completion can race a lost create response. Persistent access loss still requires restoring access to reconcile an uncertain original submission. There are no unresolved confirmed defects from the independent review.

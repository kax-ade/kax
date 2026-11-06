# Matching-rig model actions — 2026-11-06

Partial G26 from #1580, extending the existing 3D Asset Studio and Game Design service. Base is G22 core `70bb841fdd3aa740ba8a3b4f1c791d55106ae293` / plugins `573b151899fc3d2f4db4e219d07d29c3439bedca`. No automatic rigging, arbitrary rest-pose retargeting, bundled licensed motion library or pose tuning is claimed.

## Implementation and author review

The file service inspects bounded self-contained GLBs, validates explicit one-to-one joint maps, matching local rest transforms and ancestor hierarchy, and transfers selected finite float linear/step TRS tracks. It preserves the target, writes an immutable hash-named output, journals a prepared receipt, CAS-updates one exact non-Final thing and finalizes the receipt. Rollback checks both retained file fingerprints and the complete things document; an explicit retry can reconcile a receipt after binding restoration. These are separate checked writes, not a filesystem transaction. Prepared receipts remain manual-inspection evidence.

The host bridge keeps the original viewer frame/machine/workspace anchors, fixes the target service and methods, requires write authority plus host confirmation for mutations, and refuses nested-game redirection. The daemon reauthorizes the target service. Normal rendering, PBR materials and clip playback remain in the existing viewer.

Author passes checked file custody, output amplification bounds, clip/accessor remapping, unknown-field preservation, response/history quotas, stale asynchronous work and package contents. They added duplicate-track refusal, unit rest quaternions, bounded append allocation, a 48 KiB read reply limit and generation guards through the viewer's asynchronous list refresh.

## Independent review and triage

Claude inline review timed out at 80 seconds. Large fresh Codex inline attempts also timed out; smaller independent Codex CLI sessions reviewed the GLB transformer, custody service, panel/bridge and final integration. Reviewers received inline artifacts and stated surrounding authorization/file-helper contracts, without filesystem access. These reviews supplement the tests and establish only what was visible in those artifacts.

Confirmed and fixed findings:

- Selecting a non-GLB did not invalidate pending apply/rollback results. Every selection now invalidates them.
- A stale mutation error could clear a newer operation's busy state. Error/finally paths now require the originating generation and a live panel.
- Rerendering discarded edited maps, clip selections, source paths and thing choices. Those drafts now live in component state.
- A failed new source inspection left the previous source applicable. New source inspection invalidates its inspected state; Apply also requires the displayed path to match the inspected source.
- Source joint indices were absent from mapping review. Inspection now presents both source and target bones/clips.
- An unmapped joint parent and target root both produced `undefined`, bypassing hierarchy comparison. A source joint parent must now explicitly belong to the map.
- Zero-length BIN chunks bypassed duplicate detection. BIN presence is tracked separately.
- Final receipt publication reread and accepted an external history edit as its CAS baseline. It now retains the checked prepared-write identity and verifies its expected bytes.
- Interrupted rollback could leave an applied receipt after restoring its binding. Explicit reconciliation verifies the original/new files and current things version before finalizing that receipt.
- History serialization could exceed the reader's byte limit. Every history serialization is bounded, with admission checked before output publication.
- Viewer list-reload failures bypassed the selection guard. The failure path now uses the same current-operation predicate.
- An older ordinary refresh could invalidate post-apply navigation, and its error could surface in scene mode. All list refreshes now share a generation; success, error and busy-state cleanup check that generation and active mode. The actual refresh method is covered with controlled transport/render boundaries.
- Instructions omitted the action-file location restriction. They now require workspace-relative source paths under assets or public/assets.

Rejected finding: overwriting distinct `row.file` / `row.look.file` values. `CatalogueStore.source()` already calls `validRow()` on every row and rejects conflicting bindings before either apply or rollback receives them. A regression exercises that inherited validation. No redundant second policy was added.

## Evidence and limits

Validation: 114 Game Design Node tests, 14 panel/actual-refresh tests, four IPC cases against the built service package, three new host bridge tests and 35 existing viewer host tests pass. Full client: 8,222 pass /32 skip (566 files); the other 35 TS/Go projects pass with a real Postgres fixture. Rust workspace: 5,211 pass /one relay-grantee timing failure /50 ignore; the complete 12-case affected file passes on retry. Workspace Clippy with all targets/features, Rust and Tauri formatting, full ESLint, Go lint, typecheck, doc links, frozen lockfile, production client and all 27 plugin builds pass. Broader browser execution is recorded in the paired PR description. The backend tests use numeric GLB track assertions, real temporary project files, failure injection and actual service IPC. Panel tests cover stale success/error/disposal, retained drafts and both rig lists. Behavioral mutations remove guards and must fail before restoration.

The browser scenario runs the actual packaged 3D frame/PBR renderer and host confirmation, but its model service is an explicit scenario double. It proves panel/renderer integration, not browser-to-real-file-service end-to-end execution. Separate service IPC tests verify real GLB output and catalogue binding. Screenshots are inspected after the final package rebuild. No paid generation, network model provider, engine launch or runtime game-integration proof is involved.

Native workspace/build attempts encountered recursive dependency-link scanning, disk exhaustion and a stale shared protocol artifact. The worktree's dependency entries were temporarily moved, old reproducible Cargo caches reclaimed and the protocol artifact rebuilt; final results are reported rather than treating those earlier attempts as passes.

Fourteen behavioral mutations were falsified red and restored green: selection invalidation, stale error fencing, draft retention, rest transforms, things CAS, duplicate tracks, ancestor mapping, prepared-history CAS, history byte quota, interrupted rollback reconciliation, duplicate BIN, refresh generation, active-mode error fencing and source-inspection identity.

Rendered evidence: [mapping review](./preview.png), [retained version](./retained.png). Both were inspected after rebuilding the actual frame package.

## Full browser correction

The complete browser sweep finished with 1,136 pass /five fail /five skip /one not run. Two scene cases exposed a real integration defect: rendering a scene GLB called the ordinary model selector and reopened ModelActions. The selector now deactivates that panel in scene mode. An actual-selector regression passes and fails when that guard is removed. Three store layout failures were ambiguous title selectors matching both the title and Open Game Design; their selectors now target the existing details button. The complete affected scene/store files plus the new model action flow pass: 11 cases. An initial retry used the wrong readiness port and timed out before testing; the corrected port run is the result above.

A fresh independent Codex inline review of these corrections found no further code/test defect. It correctly required the plugin correction to be committed and the core gitlink advanced; both publication steps are included in this follow-up. The final panel/actual-refresh total is 15; the total falsified behavioral guards is 15. The blocked timing project also passes separately at 11.8 ms/title frame (30 ms ceiling).

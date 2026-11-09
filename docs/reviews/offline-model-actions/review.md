# Offline model actions: validation and review

G26 follow-up on core #1644 (`6dc37ec8d35cdd28b28464fcbf85f4d62439d2a5`)
and plugin #68 (`79921b7e959a0e8ba56fbf950566af217b1047ac`). This is partial
parity: rig creation, editable pose tuning, action thumbnail cards, FBX conversion and
engine/provider integration remain outside this change. G09 is deferred; OAuth is excluded.

## Implementation and provenance

The independently authored retargeter uses quaternion/world-rest frames, explicit compatible
joint maps, uniform positive scale and reviewed root displacement. Complete finger chains
use anatomical palm frames; incomplete hands omit their finger tracks. The 252 motions and
52-bone numeric recording are third-party CC0 Quaternius UAL1/UAL2 data, extracted from the
pinned Gear Zero source `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2` without its
application code, translations, tags, thumbnails or UI. The importer records exact hashes
and license provenance; the original CC0 text and generated third-party notice ship together.

Library search and real GLB preview use the installed Game Design service without network,
sign-in or inference. Application retains the source and uses the existing immutable output,
whole-catalogue CAS, explicit host confirmation and rollback receipts. Separate assets do
not change a thing and cannot pretend to roll back a binding. This remains cooperative local
filesystem custody, rather than a malicious-concurrent-process sandbox or multi-file transaction.

## Independent review and triage

Author review preceded outside passes. Claude CLI timed out after 45 seconds; fresh Codex CLI
sessions reviewed concrete inline artifacts with filesystem/command access prohibited. These
passes cover the supplied text only; they did not independently execute tests or inspect callers.

Every reported finding was confirmed and addressed; none was silently dropped:

- Validate preserved accessors, including matrix-column and accessor-offset alignment, before
  appending clips. Reject invalid normalized flags, nonfinite float values and invalid skin,
  mesh or animation accessor references. Check preserved animation shapes and increasing times.
- Restrict source palm geometry to the same mapped subset as the target when a finger is missing.
- Empty viewer refresh invalidates pending reads, selected paths and the action panel.
- Preserve valid long animations and implicit-zero time accessors under the parser's shared
  float budget; transfer-only keyframe limits must not reject an existing animation.
- Permit omitted trailing matrix padding while retaining aligned column/element strides.

An added scene-assets browser batch found a regression in the new isolated renderer containers:
the shared stage lost its scene-selection/thumbnail hooks and nonbubbling pointer events.
The stage now forwards those hooks and events only to/from the committed current renderer;
clear/dispose removes them. A fresh inline independent review of that correction returned no
concrete defects. The regression test also fails when the thumbnail proxy is removed.

The final binary-transport review found no separate transport defect. A real browser run exposed
the bridge's 64 KiB JSON floor: a 194,116-byte preview could not travel as base64 JSON. The trusted
host now verifies decoded size and SHA-256, then uses the existing transferred-byte channel;
opaque plugin frames check transferred length and consume the ArrayBuffer without SubtleCrypto.

## Verification and retained failures

- Rust workspace with a freshly built Go relay: **5,233 passed, 51 explicit ignores**.
- Full TypeScript/package/real-Postgres Go run passed; client **8,240 passed, 32 skipped**.
  A prior full run failed on a new test's case-sensitive error matcher; that matcher was fixed
  and the full command rerun successfully. Latest Game Design package: **150 passed**.
- Focused math/library/model panel/viewer set: **86 passed**. Includes actual world-pose,
  finger, helper, scale, stale/CAS, preserved-data refusal and valid cubic/long/zero/matrix cases.
- Source and built-package service IPC: five cases each, including actual preview bytes and
  immutable application. Reproducible fixture check verifies 406,742 fixture bytes, a 194,116-byte
  preview GLB and SHA-256 `67f994e45bf233c105888a5abdac65226fb1f3ae0d68b75f30866b09dd7efc8a`.
- Guard removal was falsified for preserved accessor bounds, incomplete-hand symmetry,
  whole-things CAS, empty-refresh invalidation, transferred-byte length, trusted-host SHA-256,
  normalization, preserved animation references/times and scene thumbnail forwarding. Each mutant
  failed; restored checks passed.
- All TypeScript, Go and Rust/Tauri lint floors, typechecking, production build, documentation
  links, third-party notices and generated-fixture checks passed. The first CLI build reused
  stale protocol artifacts from another worktree; a narrow local-package cache clean followed
  by a successful exact-tree rebuild resolved it. No Rust source was changed for that failure.

The CLI used for daemon-backed tests was rebuilt from this worktree and copied to an immutable
test path. Binary SHA-256: `4b4b29c8a53886e795b101d921e69231394545d2ea336f836810acd2cd159678`;
Rust source-set SHA-256: `544b7d600ec4a2d451607934b7490181fa4dd8ddc849339afeb99a8ebf0a2498`.
The interactive development daemon, desktop and Vite processes were reused and left running.

Browser validation is recorded below. Earlier focused browser attempts
included one large-preview transport failure and diagnostic repeats; only the corrected rerun
passed. Inspected preview/application screenshots show actual skinned mannequin animation,
two real clips, playback controls and retained-version rollback UI. The browser scenario doubles
the host/file-service responses using bytes generated by the real service; it does not claim a
physical-engine or production-provider end-to-end test. No paid calls or registry publication occurred.

The expanded 14-case scene/model/Blender browser batch initially had 12 passes and two thumbnail
failures. Those failures identified the scene-hook regression above; low free memory was observed
but was not treated as the cause. The corrected batch passed **14/14** in 49.2 seconds. The full
client suite was rerun after that correction: **8,240 passed, 32 skipped**. The complete standard
broad browser run passed **1,147 tests, with five skips and zero failures**, in 20.5 minutes. The roster timing case measured 11.6 ms per title frame against its 30 ms ceiling.

# FBX preflight implementation review

Recorded 2026-11-09. This covers the scanner in
[`model-fbx-budget.mjs`](../../../plugins/game-design/model-fbx-budget.mjs)
(`inspectFbx`, `preflight`, `fbxImage`) and its
[focused regressions](../../../plugins/game-design/model-fbx-budget.test.mjs).
It does not establish worker, browser, native, service, or output-GLB correctness;
the parent implementation owns those integration checks.

## Final supported subset and limits

These checks run before Three.js FBXLoader receives the bytes. Unsupported input
is refused; this is a conservative converter subset, not general FBX support.

| Area | Scanner contract |
| --- | --- |
| Encoding | Binary FBX 7400/7500 only; source at most 4 MiB. |
| Binary records | Depth 64; 20,000 records; 100,000 properties; safe 64-bit integers; exact record/property boundaries; root terminator must be within Three's footer window. |
| Retained/inflated data | 8 MiB retained scalar/string/raw data; 1 MiB per non-image string/raw property; 8 MiB per array, 32 MiB cumulative actual inflation, 2,000,000 aggregate array elements. Compressed input is pushed in 256-byte chunks and actual lengths must match declarations. |
| Numbers and names | Finite floats with absolute value at most 1e9; safe integer arrays; NUL-truncated names match Three. Object.prototype names and loader bookkeeping names are refused. |
| Executable properties | Properties70 below Objects/GlobalSettings requires supported types, exact arity, finite typed values, and independent schemas for known transform/texture/material names. Ordinary records cannot forge those semantic properties. Ordinary ShadingModel is exactly one leaf string. Definitions/header metadata is outside these executable-property checks. |
| Object graph | Unique Objects/Connections roots, positive unique object IDs, at most 2,048 objects and 2,048 semantic connections (raw C-record cap 16,000); checked connection kinds/roles; no executable nested containers. |
| Scene | At most 32 geometries, 256 models and 256 node attributes; model hierarchy acyclic, one parent, depth at most 32; one mesh model per geometry and one geometry per mesh model. |
| Geometry | Meshes only; triangles/quads only; at most 100,000 source vertices, 400,000 corners, 100,000 faces, 300,000 expanded vertices, all aggregate; indices and face termination checked. No NURBS or morphs; geometry/skin/animation ownership restrictions bound expansion. |
| Attributes/materials | At most two contiguous UV layers and one normal/color/material layer; supported mapping/reference modes with exact lengths and bounded indices; 32 materials globally, eight per model. |
| Skin/bind poses | At most one skin per geometry; 160 deformers, 128 clusters globally, four influences per vertex and 400,000 influences globally; unique cluster vertex indices, weights 0..1, 16-value matrices; no shared cluster/bone fan-out. At most four bind poses with 256 checked entries each. |
| Animation | Eight stacks/layers, one layer per stack and one stack per layer; 256 T/R/S curve nodes, 768 curves; unique model/layer/axis ownership; 1,024 keys per curve and 16,384 globally; strictly increasing times within 0..600 seconds. |
| Rotation interpolation | Animation Euler values at most 36,000 degrees absolute; adjacent deltas at most 180 degrees, bounding Three's subdivision work before track allocation. |
| Images | Eight Texture and eight Video records; each Texture has exactly one checked Video child; unique case-insensitive Video basenames; exact flat external sibling PNG/JPEG names; safe relative metadata allowed for embedded images. Raw embedded bytes only, embedded extension/header agreement, at most 2,048 × 2,048 per image, 8,000,000 aggregate pixels and 4 MiB encoded bytes. |

The authored embedded and sidecar fixtures both pass. The sidecar fixture retains
the expected 34,076 inflated bytes. Acceptance of these two fixtures does not
establish compatibility with arbitrary exporter output.

## Independent review and triage

The implementer self-reviewed before independent review. Claude was unavailable
earlier in the session (45-second attempts, recorded in the
[design review](./review.md)); fresh Codex sessions received inline artifacts
with explicit instructions not to use tools or read files. A full high-effort
attempt stalled for approximately six minutes and was stopped without a verdict.
A fresh low-effort full review and subsequent focused fresh reviews completed.
The failed attempt is not counted as a clean review.

| Review finding | Triage and final action |
| --- | --- |
| Full low-effort review: P1, a child attrName='R' supposedly overrides a checked T curve-node label and bypasses Euler limits. | **Rejected as stated.** Exact Three 0.185.1 BinaryParser.parseNode assigns the checked nonempty attrName **after** parsing children (lines 3803–3808 of the reviewed loader). The claimed T→R override is restored to T. A later independent pass confirmed this ordering and triage. Metadata-named children are nevertheless refused defensively. |
| Full review: P2, Properties70 permits numeric strings or missing vector components. | **Confirmed and fixed.** Supported vector/scalar/text types now require exact arity and typed finite values; boolean/time contracts are explicit. String poison and malformed vector regressions added. |
| Full review: P2, ordinary singleProperty=true can change how Three attaches an otherwise checked Geometry. | **Confirmed and fixed.** Ordinary bookkeeping record names are refused, including singleProperty, propertyList, id, name, attrName, attrType, a and connections. Regression covers every reserved name. |
| Follow-up review: High, a known transform name can declare Number/KString instead of a vector type. | **Confirmed and fixed.** Known executable vector/scalar names enforce their own shape independently of the supplied type. Regressions cover transforms, texture scaling and material values. |
| Follow-up review: High, an ordinary Lcl_Scaling/value child constructs an unchecked semantic property. | **Confirmed and fixed.** Ordinary records with known executable semantic names are refused; those properties must originate in checked Properties70 entries. Regression covers transform, texture and material names. |
| Semantic follow-up: P2, an ordinary nested ShadingModel/value can still contain a number. | **Confirmed and fixed.** Ordinary ShadingModel requires exactly one leaf string; Properties70 ShadingModel also requires one string. Valid ordinary 'phong', nested numeric poison and scalar numeric poison are covered. |

An earlier focused review found no visible defects in boolean/NUL/single-property
alignment. The final focused ShadingModel correction review returned “No defects
visible in this correction.” All clean results are limited to the pasted code
and loader excerpts; the reviewers ran no tests and inspected no other callers.
The inherited Object.prototype-name guard was implementer hardening; the
follow-up reviewer reported no concrete bypass visible in the supplied material.

## Verification evidence

The completed focused run reported **19 tests, 19 passes, zero failures/skips**.
Direct ESLint over both assigned files exited zero. No Cargo, browser or native
checks were run by this parser subtask.

Five meaningful guard mutants each failed an intended regression, then the
original code was restored and the focused suite passed:

- Expanded-vertex cap 300,000 → 3,000,000: repeated-quad refusal failed.
- Euler adjacent-delta cap 180 → 1,800,000: 181-degree refusal failed.
- Vector schema replaced with unconditional acceptance: malformed-vector refusal failed.
- Semantic-name vector contract removed: declared-type-lie refusal failed.
- Ordinary semantic-child restriction removed: forged-property refusal failed.

The following task-local logs are **not committed artifacts** and may disappear
from /tmp. Their basenames and SHA-256 values identify the actual evidence used;
this record does not claim durable availability of their contents.

```text
SHA-256                                                           /tmp basename
c738c0156ece166d8f7f7b50d02ca38f5dd778bad1a53792eba9191fbe1db4c0  cadre-fbx-preflight-boolean-review.log
c14fcc1492647f0f4123c76fff831a28d30a8c08dbbcda715bb23b5d23b8b3b8  cadre-fbx-preflight-review.log
f29abb781682b14df9f9aa93d9703c6d31b226346b502603a833256e393d6612  cadre-fbx-preflight-review-low.log
a58a38069a2e53c7b16a63b7bce5b4e4af5e9157cde593ebcb1687a9a7bf51bc  cadre-fbx-preflight-fixes-review.log
bd54ada5bcf8326cb5f956ab6bba05a47ac6afae65b1913d078176eeae89c608  cadre-fbx-preflight-semantic-review.log
44fd170987d6d37173ece4b6f1031c30fa9208bb16b4dd5a97b53761e5359147  cadre-fbx-preflight-shading-review.log
bac2342972d6f79c2257ec5a8cc9a79139e1534f2ca9312c3dae1db8ce347edb  cadre-fbx-preflight-red-geometry.log
1e65ecd500e4a5ee1271e8f8c6a9049ecd13f588e1a44ef90e17f691b5238bd1  cadre-fbx-preflight-red-rotation.log
8188c2e64d5714f70c229ae8f4094f923468578a1b1ceab8c16e42d0582d88c1  cadre-fbx-preflight-red-properties.log
47b49fb43e25bbb6c5e361e44f8f162f8d7e4e7eb1422b8e565e24b07fde837a  cadre-fbx-preflight-red-semantic.log
8414d5a8e4072d49a9c9f77f0332789df6d55f6b4f127082a02638d29f07babf  cadre-fbx-preflight-red-ordinary.log
9ecc5acb4c904a25d39f717975adc619f2e8993cc7a014897ba55f47416d7bf7  cadre-fbx-preflight-restored-final.log
```

Reviewed final source and fixture SHA-256 values, relative to plugins/game-design:

```text
2625a4e4b6594da22ac44ec5cd087aca879ec5ae41bc7ca6b78ee14a1f45e378  model-fbx-budget.mjs
676b0104b252be5a96001ae3fc13c96f5416487de0ad5a2362a34e893b62791b  model-fbx-budget.test.mjs
2b6de26bb465e76d0985ef8f7688016655515973fcaef40ac8c602e09c8c55a3  fixtures/fbx/humanoid-embedded.fbx
c586badfd03a59d7e525acb6f16676f8a81daf736cf51947c8924da332f7d587  fixtures/fbx/humanoid-sidecar.fbx
```

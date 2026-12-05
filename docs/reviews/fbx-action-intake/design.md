# FBX intake for offline humanoid actions

Status: implementation and validation in progress; not published.
This follows the independently written action-thumbnail implementation, not a
copy of Gear Zero source. The behavioral source checkpoint is39ae325a. Its
current user documentation describes converting a rigged person's FBX into a
GLB, preserving texture appearance, retaining the source and refusing unrelated
destination collisions before opening the offline action library. Generic rig
creation, arbitrary animation authoring and 2D rigs are separate features.

Cadre lists FBX through the 3D previewer. Selection now opens the intake panel without parsing raw FBX on the main thread. The connection is producing a supported GLB that the existing offline action
library can inspect, preview and apply to. The existing fixed Blender tools
accept only static GLBs; changing that contract silently would be incorrect.

## Intended behavior

A selected workspace FBX offers an explicit conversion action in 3D Asset
Studio. It describes the original file and creation of a separate GLB. Merely
selecting, opening or previewing a file writes nothing. Conversion is local,
uses no provider account, and installs no native program. If conversion or
humanoid inspection refuses the model, the source and existing game assets
remain intact and the UI explains the relevant limitation.

Explicit import of a successful conversion creates an immutable content-addressed
asset under assets/imported/models. It does not automatically change a thing,
update game code, spend funds or apply an animation. The user can open the converted model
and use the existing action-library mapping, preview, apply and rollback flow.
Using a separate content-addressed path matches Cadre's current import model;
it avoids relying on a same-basename file having trusted provenance.

## Custody and authority

The service reads only a bounded regular FBX under assets or public/assets,
using the existing project identity, path-custody and symlink protections. A
receipt records game identity, exact source path/hash, converter version and
bounded output hash as an unverified source association. Commit requires write
authority and explicit user action. It revalidates the exact source, project
identity and every texture snapshot, validates the returned self-contained GLB
with the supported-model parser, then creates a new immutable file without
overwriting a conflicting destination.
An identical existing result may be reused only after checking all bytes.

Converted browser bytes are untrusted service inputs. Client-provided success,
rig suitability, expected versions or output hashes cannot bypass validation.
The daemon/plugin service remains responsible for mutation authority. Failed
or stale operations cannot leave an actionable result claiming it was imported.
Late completion after model, game or connection changes must be ignored while
retaining any already committed asset receipt for explicit inspection.

## Conversion implementation constraints

Use public Three.js FBXLoader and GLTFExporter APIs, pinned to a compatible
version with notices; do not use or translate proprietary conversion code.
Run conversion away from the interactive UI with a cancellation deadline.
The work remains in the existing sandboxed plugin boundary and must not gain
arbitrary host filesystem or network access. Import the compatible public
Three.js modules explicitly into the worker. FBXLoader's DOM-based default
TextureLoader cannot simply be reused there: supply a checked ImageBitmap
loader and an OffscreenCanvas-capable exporter path, waiting for all texture
loads before export. Unsupported worker/image APIs cause a clear refusal;
they do not trigger a main-thread or network fallback.

Budget validation happens before FBXLoader, not after an unbounded allocation.
Binary FBX record offsets, lengths, depth, node/property counts, integer widths
and compressed arrays require explicit limits and bounds checks. Declared
inflated sizes are insufficient: compressed arrays must be streamed through a
bounded decoder, checking actual output and cumulative expansion before the
loader processes them. Feed compressed input to the streaming decoder in
bounded chunks (initially256 bytes), stop immediately on actual/cumulative
expansion overflow, and verify measured output matches the declared typed
array count. A single whole-input push followed by a size check is insufficient.
Reject text or unsupported binary versions with a
specific explanation rather than silently producing partial models.

Supported texture pixels must be retained. Phong/Lambert materials use a GLB PBR
approximation, so the preview is the appearance check. Every embedded or bridged
image needs byte and pixel limits before image decode; only supported raster
formats are accepted. External resource requests must be confined to exact
workspace sibling references through the existing byte bridge, with an
aggregate budget, and no arbitrary URL/data fallback. If those guarantees
cannot be met for a model, refuse conversion without dropping textures.

The result must be a single self-contained GLB with supported mesh/skin data,
finite transforms and usable humanoid mapping. Exporter conversion can lose
FBX features: unsupported deformers, materials, constraints or scene structures
must not be advertised as faithfully retained. Bound the output independently
of the input and inspect it before allowing the import action. The service independently checks embedded
output image headers, dimensions, aggregate pixels and encoded lengths before
mutation; browser validation is not an authority boundary.

## Initial schema and numerical limits

`model.fbx.source` takes `{path}` and returns `{gameId,path,sourceVersion,
size,base64,resources:[{path,version,size,base64}]}`. The service parses the
bounded FBX resource references and snapshots only those exact regular sibling
PNG/JPEG files, with the same path/symlink limits, before returning bytes.
Missing resources are explicit refusals; filenames never become network URLs.
Embedded images remain covered by the source hash. `model.fbx.import` takes
`{path,expectedGameId,expectedSourceVersion,expectedResources:[{path,version}],
converterVersion,base64,size,sha256}` and returns the
verified created/reused asset `{path,version,sourcePath,sourceVersion,receipt}`.
Replies and requests use the existing segmented large-payload transport; they
must not raise the64KiB ordinary JSON frame limit. Import verifies the exact permitted resource set and versions against current
FBX references, not an arbitrary client-supplied list. Every sidecar is checked
again under the existing write transaction. The worker receives only these
byte snapshots, uses synthetic tokens for texture references and refuses any
unmapped request. A receipt records checked
input/output identities, not cryptographic proof that untrusted bytes were
semantically derived from the input.

Start with binary FBX7.4/7.5 and a4MiB source/output ceiling, a4MiB aggregate
source-plus-sidecar snapshot ceiling, a10s conversion
deadline, depth64,20k records,100k properties and16k raw C records; the
executable Connections container is additionally limited to2,048 edges. Reject
unsafe/nonintegral64-bit offsets. Cap individual inflated arrays at8MiB and
all actual inflated arrays at32MiB, validating declared and measured lengths.
Cap retained scalar/string/raw data at8MiB and1MiB per non-image property.
Images are PNG/JPEG only, at most2048×2048 and8M aggregate pixels; no more
than8 images or4MiB compressed image bytes (also subject to the stricter
aggregate snapshot ceiling). Reject unrecognized image headers
before decode. Output must also fit all existing supported-model limits
(512 nodes,8 skins,128 joints per skin,64 clips,4096 accessors/buffer views and
the existing float-component budget). Export with explicit TRS nodes and
include hidden model/skin nodes, preserving supported existing clips.

These are explicit initial product limits, not claims that all FBX rigs fit.
Document refusals and supported material/animation subsets; require a real
rendered preview before import and do not claim perfect FBX appearance or
constraint fidelity. Texture pixels must not be silently omitted when they
cannot pass custody/decode checks.

The pre-loader object graph additionally bounds 32 geometries, 256 models,
100,000 input vertices/faces, 400,000 input corners and 300,000 expanded
vertices; triangles/quads only. Acyclic single-parent model/skin graphs and
unambiguous OO/OP edges bound fanout. At most four weights per vertex,
eight source stacks/layers, 256 curve nodes, 768 curves, 1,024 keys per curve
and 16,384 total keys are accepted. Rotation steps above 180° refuse before
FBXLoader's interpolation subdivisions. All typed arrays together contain at
most two million elements, bounding the public loader's JS-number copies.

The service independently bounds output decoded accessor bytes and expanded
primitive/clip references to 8 MiB each, at most 128 meshes/512 primitives.
In-flight image decodes are shared by exact Blob and reserve the cumulative
byte/pixel budget before the decoder. Receipt creation refuses a new entry
when the directory already contains 128 entries; existing identical imports
stay idempotent. Read-only history verifies content-addressed receipts/output
and returns at most eight source associations.

## Verification required before publication

Use an independently authored procedural skinned FBX fixture, including an
embedded/bridged textured case, with an identified generation command and
license. Verify actual loader/exporter bytes rather than a fake success reply.
Cover supported binary versions, malformed/cyclic offsets, compressed-size
lies, expansion limits, image dimensions, prohibited URLs, unsupported rigs,
source replacement, revoked write authority, stale completion, destination
collisions and repeat imports. Falsify meaningful budget and source-custody
checks before restoring them.

Drive the real plugin iframe against actual locally produced conversion bytes,
inspect dark/light and narrow renders, and verify that the imported GLB can
preview a named offline action with no original/catalogue change. Preserve
host doubles and native-custody proof as distinct evidence. Run the required
package/client/browser, real-Postgres Go, real-relay Rust, type/build/lint,
notices, version and documentation checks, using the shared resource queue.

The custody and budget promises above must not be weakened merely to
accommodate a test fixture. Completed design/code review is recorded in the
[review record](./review.md); completed integration checks and their limits
are recorded in [validation](./validation.md). Review alone does not establish
compatibility.

Author follow-up during independent review identified sidecar version custody,
DOM-dependent default texture loading, bounded compressed pushes and service
validation of output image budgets. Those constraints are explicit above. The
initial reviewer received the prior draft and timed out without findings.
The corrected self-reviewed draft received a fresh inline Codex review at
low effort after the first attempt timed out; it returned `[]`. This result
means no concrete defect was found in the supplied design text. The reviewer
ran no tests and inspected no surrounding callers or loader implementation.
See [review record](./review.md).

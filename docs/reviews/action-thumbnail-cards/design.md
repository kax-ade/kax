# Offline action thumbnail cards

Gear Zero source at 39ae325a has an expressive-frame skeleton thumbnail and
individual in-memory playback for each offline action. Cadre #1647 provides
the complete licensed library and selected-set preview, but lists text only.
Implement independently from the behavioral audit; copy no proprietary source.

The existing read-only motion inventory will add an optional `pose` field per
action. A versioned numeric payload contains 23 fixed body/head points with
normalized x/y and depth, and the selected frame index. Select the frame by
the sum of shortest world-rotation distances from rest across body bones,
excluding fingers. Reconstruct body positions through the existing rest
hierarchy and sampled parent world rotations. Fit a fixed oblique orthographic
view with padding and a minimum world span; round bounded finite numbers.
Only bundled, integrity-checked CC0 tracks contribute. Cache at most252 poses;
the existing32-action page and wire bounds remain. No image network or GPU
rendering, target-model writes, new service method or inference.

The existing renderer will validate the optional versioned payload before
constructing SVG elements with numeric attributes (never markup strings).
Depth-sort fixed bone segments and draw a head. A visible caption explains
these are library-person poses; they do not promise the target fits. Missing
poses from an older service remain usable as text; malformed supplied poses
refuse the inventory. Checkbox labels and per-action preview buttons are
separate accessible controls. Per-action preview reuses the established
read-only, exact-model/library-version-bound GLB preview path with exactly
one action; it does not change selection or apply files.

Regression evidence: a synthetic body motion with exaggerated finger-only
motion proves frame selection excludes fingers; quaternion sign equivalence;
sampled FK compared with independent matrix composition; all252 poses finite,
bounded, and a named back-flip versus idle pair geometrically distinct;
renderer rejects
malformed supplied points and accepts older inventory; individual preview
leaves selection and game files unchanged; service-produced browser fixtures
render real cards and actual selected-action GLB playback. Exercise keyboard
selection and dark/light screenshots. Falsify new behavioral tests before
putting the implementation back.

Dependency: exact #1647 core455ada060f463db722d6fbe736f6101de75b9d93,
plugin131994a724fa1c0b9e410f61bbdf3aae110c335f. Publish a separate reviewed
plugin PR and exact-gitlink core draft; do not merge/auto-merge. Follow local
test/lint floors with scheduled Cargo/Postgres/browser leases. FBX intake,
2D assembled rigs/move tuning and generation routing remain separately
audited work; this PR makes no claim to implement them.

## Exact numeric contract and review triage

`pose` is optional for backward compatibility. When present it must be
`{version:1, frame, points}`. Frame is an integer0–3999, denoting the existing
uniform30Hz bundled track sample, time `frame/30`. Points has exactly69 finite
numbers: x/y in[0,1], normalized depth in[-1,1], for these points in order:
hips, spine, spine-mid, chest, neck, head, shoulder-l, upper-arm-l, forearm-l,
hand-l, shoulder-r, upper-arm-r, forearm-r, hand-r, thigh-l, calf-l, foot-l,
toe-l, thigh-r, calf-r, foot-r, toe-r, head-top. Edges are the existing
libraryRig parent links between the first22 joints; head→head-top gives the
head centre/radius and is not an extra limb stroke. Unknown versions and
malformed supplied payloads reject the inventory before replacing usable
state. SVG is decorative; visible text names the action and the button.

Candidates are every integer sample0..frames-1 including endpoints; earliest
maximum wins. Quaternions are normalized and sign-equivalent. This library's
fixed binary format has52 sampled world rotations plus sampled root position,
at30Hz. It has no scale or per-bone translation channels; rest offsets plus
animated parent rotations define other positions. The root sample is included
before fitting; world travel disappears under fitting intentionally. General
glTF animation is not accepted by this helper. Oblique view is30° yaw/10° tip,
fit x/y/depth together with at least1m span and14% margin, rounded to0.001.

Independent review: Claude timed out after45s; fresh ephemeral inline Codex
review returned four P2 hypotheses. Contract ambiguity confirmed and specified
above. FK channels and sampling concerns are narrowed by the actual fixed
binary format (not arbitrary glTF), now explicit; root positions are included.
Unqualified distinctness assertion confirmed and replaced with a named pair;
legitimate identical silhouettes are allowed. No implementation began before
this triage.

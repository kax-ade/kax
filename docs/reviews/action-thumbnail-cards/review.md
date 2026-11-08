# Review and validation record

The source audit is behavioral only: Gear Zero39ae325a's action library shows
an expressive-frame body figure and offers individual model playback. This
implementation uses Cadre's existing CC0 binary tracks and independently
written numerical projection/SVG; it copies no proprietary implementation.

Author review preceded independent inline review. Claude timed out after45s
for design and implementation; fresh ephemeral Codex sessions reviewed the
supplied artifacts. They ran no tests and inspected no callers beyond the
inline material. Their findings are hypotheses triaged against this tree.

Design findings: exact numeric payload was underspecified (confirmed, now
documented); arbitrary animation translations/scales and sampling timelines
were concerns narrowed by the actual52-world-quaternion/root-position,30Hz
format; unqualified silhouette distinctness was invalid (confirmed, replaced
by a named backflip/idle pair). See [design](./design.md).

Four implementation findings were confirmed and reproduced before fixes:

1. Checkbox selection removed the focused control: restore the same card's
   checkbox focus after render; browser and unit regressions assert it.
2. Synchronous invalid joint-map JSON escaped the callback's catch: invoke
   callbacks inside an immediately executing async boundary, preserving
   invocation order and presenting the error without a bridge request.
3. Failed/stale inventory refresh retained old actionable controls: invalidate
   inventory/selection on an active failure, and clear old errors on success.
4. Rejecting a25th action never rendered its explanation: render the status
   while preserving focus and the24 chosen actions.

Both correction pairs had red regressions before their fixes. All22 panel
tests pass after correction. The final independent correction review returned
`[]`. No finding was silently dropped; arbitrary-format concerns were narrowed
with the fixed binary-format evidence above. Reviewer text is retained beside
this record.

Initial behavioral red: three pose tests failed because thumbnails were
absent; two initial card tests failed against the text-only renderer. Green:
all252 paged poses are bounded/finite, quaternion signs are equivalent,
finger-only motion cannot select the frame, endpoints are sampled, and FK
matches a rigid-quarter-turn geometric oracle. Full Game Design153 tests
passed before the final UI-only corrections. Remaining package/integration
checks are recorded below once complete; no broad-pass claim yet.

Retained setup attempts: initial plugin build, viewer-reload test and top-level
typecheck failed because the fresh worktree had no protocol build artifacts.
Building protocol/crypto/transport/adapter in dependency order restored those
checks. No product source was changed to conceal that setup failure.

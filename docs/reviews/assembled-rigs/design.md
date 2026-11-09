# Assembled 2D character data moves

Source inspected at Gear Zero Desktop `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`:
`src/shared/game-rigs.ts:1–32` documents picture parts and parented pieces;
`src/shared/rig-moves.ts:1–28,193–298` documents numeric interpolation, held
show/part keys, loop seam and scoped multiplicative dials; `RigDetails.tsx:1–9`
and `RigMoves.tsx:147–193,266–320` implement selected/grid playback, frame controls,
values and correction requests. `src/main/core/game-rigs.ts:1–7` makes clear that
only game code/Gear writes pose data; there is no generic 3D pose editor to port.
The original additionally films code-only moves in hidden windows, attaches
marked frames/strips to correction requests, and pushes values to Live.

This first separate draft pair implements the complete **data-rig** workflow in
Cadre's existing Game Assets frame and Game Design service. It is a clean
implementation of the external data format and observed behavior; proprietary
source code and assets were not copied. The procedural robot fixture is CC0.
The broader G26 objective remains open for code-only filming and visual correction
evidence; the data workflow's known limits are documented in the current guides.

The branch starts from FBX core #1655 `46a7e0940da06be35ca498d003dec6620fd016bb`
and unions current G25 #1616 `77131a22364a95624b6e56e195162f7be44853b0`.
The plugin union starts from #77 `8b8ae478ba5ac0b20e2d2b3b5c13a51b21587b69`
and G25 #46 `55b065115278a4b64d4906d5d3dd2c524122f0c2`. Existing draft heads
are preserved. The only integration conflicts were the IIFE-worker build config
(retain the newer FBX source helper) and Game Design release version (new 0.7.0).

The host authorizes the workspace and write bit. The service resolves only
thing-linked rigs, rejects links and unsupported paths, checks finite budgets
before image decoding, and exposes bounded picture chunks. A snapshot fingerprint
covers the manifest, things, rig, values and every part/overlay picture. Save is
limited to declared, existing numeric dial slots within their bounds, rejects
Final, uses the existing cooperative design lock and atomic CAS, and replaces
only selected number literals. Existing Node path-fence limitations against a
malicious concurrent native directory swap still apply; protected workspaces
remain deferred. The frame evaluates no game script and calls no provider.

The browser draws parented joints with turn/translation/scale; stretch and
visibility affect only the current picture. All parts draw in pose order.
Scalars/pairs interpolate linearly, discrete tracks hold, loops interpolate the
last-to-first seam, turn dials expand around the track midpoint, stretch dials
expand around 1, and same-track dials multiply. Frame stepping/scrubbing is at
30 fps. Time dials scale the playback clock. Drafts preview locally, stay after
save conflicts, and reset/reload explicitly. A hidden rig tab suspends animation.
Composition allocations are bounded independently of source image budgets.

Correction requests pass only fixed structured fields to a service which
rechecks the source snapshot and builds the composer text. The host rechecks the
bound chat, scope, plugin availability and cancellation after the awaited read;
a frame cannot replace the trusted text or redirect its destination. Unsaved
preview values are included as such, without persisting them or sending a chat.

Combined dial products are bounded to ±16 and conservative joint/picture
coordinates to ±100 million. Fit envelopes include all interpolation intervals,
rotations and part substitutions rather than sparse samples. Per-move correction
drafts survive navigation; playback/tuning invalidates marks whose pose or fit
changed. At most 24 unsaved dial changes can accumulate; returning a value to its
loaded value removes that change. Save checks prospective reply size before any
file mutation. Terminal seeks identify the exact one-shot endpoint or loop start.

Things may use the original object keyed by ID, or Cadre’s array/wrapped-array
forms. Named moves may be a keyed display-name object of string starts or
`{start,...}` entries, as well as Cadre move arrays. The procedural fixture uses
the original keyed layout. The RigStore reads it directly even when the separate
existing catalogue reports a shape warning. Source things bytes remain untouched.

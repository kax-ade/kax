# Sampled film follow-up

Design for #1580 G19, stacked on spot evidence #1609 / plugin #41.

## Source audit

The authorized original is `gear-zero-desktop` commit `39ae325a`:
`src/main/live-film.ts`, `src/shared/live-film.ts`, and the stage's
`comment-film.ts` / `spot-pictures.ts`. Its reel aims at 66 ms, retains 150
960-pixel JPEG frames within 48 MiB, and never evicts solely because time passed.
It backs off for expensive captures, skips paused/missing clocks, rejects a
picture more than 100 ms after its clock stamp, and clears on clock regression
or aspect-ratio drift greater than 2%. A dragged-back comment adds a contact
sheet of up to eight frames, spaced by at least 90 ms, in chronological order.
Game-clock time and recorded-play seconds are distinct.

Cadre at `7269380c0` retains 24 thumbnails for 12 seconds at 500 ms intervals.
It already seals native provenance, checks scope/generation/run after awaits,
shares a bounded native-call lane, preserves pin accounting, and prepares only
reviewed unsent drafts. Those guarantees remain the foundation.

## Behavior

Recent frames remain opt-in. Retain at most 150 thumbnails per surface within
one host-global 48 MiB encoded budget (including pins), 32 surfaces and 128 pins.
Use 960-pixel JPEG history derivatives, no wall-age eviction, and an adaptive
66 ms minimum start interval. Schedule the next attempt after current work ends;
never catch up, overlap or queue samples. Back off by twice total elapsed work
and eight times host-side derivative work; skipped/paused samples idle 250 ms,
failed captures back off 30 seconds. User controls retain lane priority.

Read a fixed native game-clock probe with bounded output/time before the image.
The game may expose the existing G18 cooperative
`cadreGame.controls.describe().simulation` (`timeMs`, `tick`, `paused`, `seed`,
`startId`); its values are untrusted annotations, never host elapsed time or
authorization. Read bounded plain data fields without invoking descriptor
accessors; no competing clock API or runtime is introduced.
Missing clocks use clearly labelled host elapsed time. Paused clocks skip samples.
Sampled captures more than 100 ms after an available clock are rejected entirely,
without falling back to host time; manual still captures retain their pixels but
omit stale clock annotations. Measure age monotonically from before the probe
through snapshot completion. Clock regression/availability changes, a seed or
startId change, or shape drift
start a new reel without destroying already selected/pinned evidence.
Run, lease and recording-epoch changes reject late work.

No recording or replay endpoint exists in this base. Show game time when
available and explicitly report replay unavailable. Do not invent replay seconds
from host elapsed time or advertise deterministic replay. G19 remains partial
for replay integration until a recording artifact and its clock origin exist.

Selecting a historical frame can request a host-generated contact sheet of up
to eight available frames around it (90 ms spacing, prefer at most four later
frames and fill available edges). Use a single clock basis per reel. Pin all
input frames synchronously before decoding, release every pin in finally, check
lease/run after rendering, and seal a bounded sheet with its source frame IDs,
pixel hashes, clock basis and offsets. No plugin pixels, scripts or arbitrary
URLs enter this path. Gaps and reduced samples remain visible.

The sheet is a separate immutable attachment of a comment; the selected frame
keeps its own receipt and mark. Saving an unmarked frame excludes the sheet.
Comparisons continue to mean exactly two independently labelled captures.
Recovery and prepare review show the sheet; saved storage and outbox account for
its bytes through ordinary attachments. No hidden agent send or replay action.

## Verification

Falsify regressions for retention after long pause, adaptive no-catch-up/backoff,
clock regression, shape changes, late generation/epoch completions and pin/byte
limits. Cover contact-sheet edge selection, offsets, provenance, failed decoding
cleanup and cross-run rejection; exercise saved/reopened sheet attachments and
plugin selection separately from comparison. Run real browser codec/UI evidence
and actual native WebKit clock/capture evidence when the shared validation queue
is released. Unit doubles do not prove native pixel/clock correspondence.

Publish paired draft PRs only after self-review and independent inline review;
record test failures, limits, exact plugin gitlink and publication state.

# G29 local static export review

Reference: Gear Zero desktop 39ae325a11776b6606d2e3cee5d38a9e4f79f5a2,
`src/substrate/game-export.ts`, `src/substrate/export-slim.ts`,
`src/renderer/gear-zero/GearZeroUploadReview.tsx`, `src/shared/game-size.ts` and
`src/substrate/download-size.ts`. This implementation uses the source/export review concept;
it does not transfer Gear Zero site compression assumptions or claim mobile validation.

## Supported slice

Local macOS owner chooses an existing static output under an authorized project/session.
Pinned descriptor authorization and relative no-follow traversal prevent pathname replacement
from importing outside files. A bounded blocking job captures an immutable stored ZIP, with
actual included bytes, named exclusions, exact ZIP bytes and SHA-256. Known source/reference
names are held back; excluded directories and files outside the output are not scanned.
There is no speculative reachability pruning. Filename rules are disclosed rather than
claimed as general secret detection. The original project remains unchanged.

The review UUID is bound to connection/context and expires in ten minutes. Each chunk
reauthorizes the same pinned root; disable/disconnect cancels pending admissions and drops
retained archives. Two retained blocking permits bound work, including jobs that outlive a
30-second timeout. Four retained reviews cap disk usage. The host verifies every chunk and
the complete digest before invoking the established native save path. Cancelled native
selection never becomes a saved result.

G29 remains partial: reachability slimming, asset/font optimization, network estimates, touch
layouts, phone performance and save durability remain open. Static server requirements,
external URLs and excluded-file references are not validated.

## Verification and independent review

Implementer self-review found and corrected the missing binary JSON decode at the real iframe
boundary and made browser download confirmation distinct from a confirmed native save.

Claude CLI produced no output for over two minutes and was terminated. A fresh independent
Codex CLI session reviewed the complete inline service, authorization helper, host bridge,
plugin view, contracts and scope documentation, without filesystem access. Three findings:

1. **Confirmed: a pinned descendant could be moved outside while being read.** The capture now
checks the kernel path against its expected source path before opening/reading and after each
file/directory traversal. A real moved descendant regression refuses enumeration. Concurrent
owner writes are still not claimed as an atomic project snapshot.
2. **Confirmed: revocation while the native dialog was open was not connected to saving.** The
existing host export helper accepts an optional live authorization predicate. It checks before
opening, after the dialog returns, and before every bounded native chunk. A close/revocation
while choosing a destination sends no chunks and deletes the temporary operation. A native
chunk already authorized and sent may finish; an already committed save is not rolled back.
3. **Confirmed: Windows superscript device names escaped the filename rule.** Superscript
1/2/3 are normalized for reserved COM/LPT name checks; the regression includes `COM¹.png`.

A second fresh inline Codex pass found one additional confirmed usability defect: strict kernel
path equality rejected valid differently cased/normalized directory input on case-insensitive
macOS filesystems. Directory admission now resolves each opened component to its kernel
spelling and verifies that its actual parent remains the preceding pinned directory. Descendant
move checks retain exact comparisons against those canonical spellings.

Final focused passes confirmed additional portable-filename gaps: spaces before a device-name
extension, Unicode final-sigma and sharp-S aliases, and Windows invariant-uppercase dotless-i
aliases. Admission now trims device stems and retains both canonical Unicode 16 full-fold keys
and canonical-folded uppercase keys. This conservatively rejects some extra aliases instead of
risking extraction overwrites. Regressions include superscript devices, sigma, Kelvin sign,
long-s, sharp S, composed/decomposed accents and dotless i. All findings were confirmed and
fixed; none were silently discarded.

The final base is core G19 `7269380c0649cf66ad55b3adca68ff0bf0479d8d` and plugin
G19 `9c27ebae55876b2383ae882523c09dfb4637d439` (#1609 / plugin #41), preserving
the reviewed native player and evidence fixes. The unchanged pinned authorization helper has
no G29 diff. The reviewed #1614 fixture-identity collection prerequisite is applied as an
isolated commit: Node-side Playwright collection imports inert fixture IDs rather than browser
bridge implementations. The initial final-base browser collection failed without this patch;
all eight export/preview/evidence cases passed with it.

## Validation evidence

- Native G29: 10 passed, including exact immutable ZIP bytes, path swaps/moves, connection,
  context and permission binding, local-only admission, disable/disconnect/release/expiry,
  cancellation, size/type bounds and portable filename aliases.
- Behavioral falsification: removing the descriptor path check makes the moved-descendant
  regression fail; removing the host digest comparison makes the wrong-digest save test fail.
  Restoring both checks returns their suites to green.
- Broader Rust workspace: 5,251 passed, zero runtime failures, 50 ignored, with the real Go relay.
  Its last cadred doctest compilation overlapped the newly added casing dependency and used
  the previous dependency list; the separate final-lock cadred doctest rerun passed. Final
  native tests and lint were rerun after the filename fixes.
- Full workspace clippy, all targets/features: passed. Final affected cadred clippy passed
  after the last filename fix.
- Host/native-save/roster: 17 passed; plugin DOM: 3 passed. Client TypeScript and ESLint passed.
- Final desktop and web production builds passed; all 26 bundled plugin packages built after
  the final G19 base update. The web-build CSP case passed against the final web output.
- Browser export, native-preview fixture and spot-evidence scenarios: 8 passed; the export
  review screenshot was rendered and visually inspected.
- Full client suite: 571 files, 8,221 passed and 33 skipped before the isolated CSS prerequisite;
  that prerequisite has seven additional passing lifecycle cases, TypeScript and real browser
  image evidence validation. Other TypeScript/plugin/package suites passed. Go suite passed
  against a dedicated real Postgres database; object-store credential-gated round trips remain
  outside this run.
- Documentation links and the generated third-party notice check passed; the notices include the
  two new Unicode filename dependencies.


The separate reviewed CSS-loading prerequisite (#1623) also fixes screenshot collection through
the complete registry. It retains the synchronous image factory API, defers browser CSS and view
construction until authorized, and guards disposal/revocation. Seven lifecycle tests, actual
screenshot generation and real browser image evidence pass; its review is recorded separately.

The broad browser run completed with 1,112 passed, 15 failed, five skipped and two dependent
cases not run (one serial restore case and the timing project). It is **not** reported as a
clean full-suite pass: an overlapping first screenshot run shared its output directory and
deleted active trace files, and the stylesheet
fix was applied while that run was in progress. After isolating outputs and stabilizing source,
28 explicitly selected cases covering every original failure all passed, including polling,
GLTF loading, preview, thumbnails, upload/download, restore and scene-model recovery. No product
failure from that run remained reproducible in the isolated rerun. The timing case passed
alone at 12.4 ms/frame against a 30 ms ceiling, and the missed serial restore case passed
separately. The initially skipped web-build CSP case also passed after the final web build;
the remaining four skips are platform/classic-scrollbar cases.

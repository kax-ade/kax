# Published phone runtime

The original Gear Zero source at `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`
adds published-page tap compatibility (`src/substrate/touch-pad-page.ts:145–291`)
and early high-refresh coarse-pointer pacing (`src/shared/phone-frames.ts`). Cadre's
declarative touch controls alone do not supply those universal behaviors. This
implementation is independently authored from those observed contracts.

The immutable owner-reviewed export gains `cadre-phone-runtime.js` as the first
script in an explicit head. This blocking external script runs before authored game
code, independently of `data/touch.json`; static and slim exports use the same path.
Source files remain untouched. The review lists the generated file, byte lengths
and SHA for the exact transformed download.

The runtime installs a document no-op click listener for Safari's window-click
promotion and a zero-specificity `:where(html)` touch-action default. Authored
selectors can override it. On initially coarse-pointer pages, it measures 30 native
frame gaps and halves delivery while the median is below 9.5 ms: 120→60,144→72.
60/90/100 Hz and fine pointers retain delivery. Every same-timestamp cohort shares a
decision, canceled callbacks remain canceled even across skipped frames, and the
measurement repeats. This is callback pacing, not a GPU-frame or thermal guarantee.

The existing conservative HTML scanner is reused. The phone path additionally
requires a head before content and rejects any `http-equiv` meta, including
entity-encoded CSP values. Base URLs, ambiguous/unsupported markup, malformed
markers and runtime-name conflicts leave captured bytes unchanged by this step,
with a visible review warning. Insertion also refuses to move an encoding
declaration outside the first 1024 bytes. It neither guesses parser placement nor weakens a
page's CSP. Response-header CSP is unknowable at export time and may block the
runtime; the successful-transform warning calls this out. File-count, size,
cancellation and final ZIP hashing bounds apply.

Re-export requires the exact generated marker and runtime bytes, so it neither
stacks wrappers nor overwrites game-owned code. The runtime also stands down for
the original studio shim, Cadre's hidden-playtest probe/origin, and Cadre's tokenized
loopback native-preview URL shape. Native preview and hidden-playtest clocks are
unchanged; those code paths are not edited.

Validation includes deterministic source-runtime clocks, owner-authorized native
review/chunk artifacts, actual Chromium/WebKit rendering and taps, early-script
readback, overrideable CSS and deterministic clock intervals inside each browser.
No hardware refresh rate, iPhone Safari, Godot physics, storage durability,
battery or temperature certification follows from those tests. Authored saves
remain the game's responsibility as documented in the preceding save-evidence PR.

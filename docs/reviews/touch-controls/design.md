# G29 declarative touch controls for static preview/export

Base core #1637 c49c687c0ca6a24608c9fe139dc8b5fe8b1bcf35, plugin #57
e48d6ac51544e95723a8061d2eae36da9a320084. Original reference source is Gear Zero
39ae325a11776b6606d2e3cee5d38a9e4f79f5a2: `src/shared/touch-layout.ts`,
`src/page/touch-pad.ts`, `src/substrate/touch-pad-page.ts`. Independently implemented;
no proprietary source or assets copied.

The original reads a declarative stick (wasd, arrows or four keys) and up to six
buttons from data/touch.json, resolves literal/localized/word labels and sends keys
from the biggest canvas. Its shared-key holders and pointer lifecycle prevent stuck
keys. These are the parity behaviors in scope. Cadre retains its own plugin
contracts and exposes the generated helper as cadreTouch.

One bounded Rust parser and one fixed browser runtime adapt both frozen preview
captures and already captured export ZIPs. Project/source bytes are never written.
The runtime is an external same-origin asset; HTML injection adds a fixed defer tag
at the real closing body, refusing ambiguous markup. Declarations cannot inject code
into the generated helper; the existing page still runs with its ordinary privileges.
Adaptation preserves CSP and makes no sandbox claim. Hashes, counts and measured byte
reports describe actual adapted bytes. Cancellation and existing byte/file limits
also cover the generated output. Identical adapted pages can be recaptured; conflicts
refuse instead of replacing unrecognized content.

Parser differences are explicit: invalid/extra schema fields or controls refuse
instead of original silent dropping/truncation; unique ids and reserved stick are
enforced; hidden anonymous buttons get deterministic ids; labels retain at most twelve
Unicode scalar values. The compiled runtime has no network call. Optional words are
read only from captured bytes. HTML is intentionally a narrow supported subset;
base URLs, foreign content/templates/plaintext and ambiguous script/comment forms
refuse. Static UTF-8 output with explicit body closure is required.

The small companion plugin change labels adapted files as Included files and shows
net growth as bytes added, preserving untouched-export behavior. No OAuth, paid API,
OS isolation, physical-phone, iOS tap, high-refresh, durable saves, engine build or
cloud-upload-copy behavior is added. G29 remains partial.

Touch-enabled HTML also requires ordinary ASCII tag/attribute names, quoted or valid bare
attribute values, a plain HTML doctype if present, and standard comment endings.
Select and frameset contexts and stateful encoding escape bytes are unsupported. Escape
literal less-than text as `&lt;`; malformed tokenization is refused rather than repaired.

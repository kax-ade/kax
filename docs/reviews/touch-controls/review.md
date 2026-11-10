# Independent review and triage

The implementer reviewed the design, implementation, callers and tests first.
Claude's inline review did not return within a 45-second availability probe.
A fresh Codex CLI session then reviewed pasted complete artifacts without tools
or filesystem access. Its conclusions cover that material only.

## First pass

All seven findings were confirmed against the source and corrected:

1. Reentrant game key listeners could strand a diagonal stick key. Desired finger
   ownership is now published first and recomputed after each synchronous dispatch.
   A bounded reconciliation loop releases residual ownership on event feedback.
2. Recapture compared an opening tag with the entire expected script declaration.
   It now checks the exact full generated tag at the scanner position.
3. Detached pad capture loss reached the document without releasing a key.
   Document capture listeners now handle terminal pointer events.
4. Custom tags such as `script-widget` were mistaken for raw-text `script` tags.
   The scanner now consumes the complete tag name.
5. Localized labels accepted malformed values and unknown locales. The parser
   now accepts only string values under en/zh/ja.
6. Browser fixtures bypassed native HTML generation and script serving. The
   ordinary fixture now loads an external asset. An explicit separate native
   artifact proof compares real preview HTTP bytes to the reviewed ZIP and loads
   those verified bytes in Chromium through an isolated test HTTP listener.
7. Unslimmed export introduction incorrectly promised unchanged runtime files.
   The companion plugin now qualifies that promise for declarative adaptation.

The two new DOM regressions failed before the key lifecycle corrections and
passed after them. Final runtime mutations independently broke shared-key
ownership, blur cleanup, coarse-pointer gating, localized labels, reentrant
reconciliation and document capture loss; all six produced failures. Restoring
source passed all seven DOM tests. The plugin label mutation also failed and
restored tests passed.

## Correction pass

A second fresh inline Codex review confirmed three further defects, all fixed:

1. Literal less-than text could swallow later active base/script tags. The parser
   now refuses ambiguous tag starts and validates attribute token boundaries.
   Quoted values remain supported, including literal angle brackets inside them.
2. HTML comment endings such as `--!>` could hide active base tags. Only standard
   comment syntax is accepted. Abrupt endings and interior double hyphens refuse.
3. The explicit browser proof could reuse native artifacts after some producer
   changes. Its manifest now embeds compile-time hashes of all eight direct
   runtime/transform/fixture/export/capture/preview source files and the browser
   validates the expected source set and every digest before using the artifact.

Self-review additionally covered quotes in bare attributes and slash-terminated
raw-text closing tags; regression cases cover both. The export service test now
checks the actual review/chunk route with and without slimming, exact ZIP hash
and length, unchanged source, and frozen captured layout after a source edit.

A third fresh inline review found one further confirmed parsing-context mismatch:
inside `select`, browsers ignore a `style` opening while the scanner treated it as
raw text. Select and frameset parsing contexts now refuse, with regressions for
active-base and script-string outcomes. No additional artifact-freshness defect
was visible in that pass.

A fourth fresh inline pass found a confirmed ISO-2022-JP decoding mismatch: an
ASCII escape transition can hide a script opening while exposing an active base.
Touch-enabled HTML now refuses ESC bytes before scanning; parser and actual
export.review regressions cover the counterexample. Preview already serves UTF-8;
this refusal also protects exports served with legacy charset declarations.

## Limits

No finding was rejected or silently omitted. Focused native tests pass all 23
selected cases, including actual HTTP/ZIP equality and the export service route.
The grouped native guard mutation run failed all six intended regression classes;
restored full native testing passed 5,318 cases with zero failures and 51 ignored.
Full Chromium testing passed 1,134 cases with five explicit environment/build-target
skips and zero failures. The separate native-artifact and timing checks also passed;
all five screenshots were opened and inspected. The first full native run's two
failures and unchanged-source retries remain recorded in [validation.md](validation.md).
Chromium consumes native-produced preview/ZIP-equivalent bytes through an isolated
fixture listener; this does not certify macOS WebKit, an engine adapter or a physical phone.
OAuth and protected-workspace isolation remain outside this PR.

The final validation record and generated-test-output ignore change received a
fifth fresh inline Codex CLI pass after self-review. No concrete visible defects
were identified. That review noted that timestamp freshness alone does not prove
binary build provenance; the receipt also records the performed implementation
build and immutable binary SHA. No runtime or test source changed in this follow-up.

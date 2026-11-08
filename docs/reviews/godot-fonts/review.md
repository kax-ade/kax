# Pre-import Godot font review and validation

## Review and triage

The implementer reviewed the design and native artifact first. A bounded Claude inline
attempt was unavailable; independent fresh Codex inline passes reviewed supplied code and
callers. Two later full generic-policy CLI attempts timed out (120s and 240s); a smaller
low-reasoning pass succeeded, followed by independent review in another existing Codex
session. Reviewers received self-contained code/test artifacts and ran no builds or tests.

Confirmed and addressed:

- Expression/filename and exact-starter exemptions did not prove bounded runtime text.
  There are now no starter exemptions: Words loads language/configuration data, Leaderboard
  exposes external player names, and Loading executes native/resource paths. Their actual
  pinned bodies have whole-font regressions.
- Unknown formats can conceal text. Binary scenes/GLB, translation packs, unsupported
  languages and shaders retain fonts; only explicitly understood text/media enter analysis.
- Uppercase Unicode escape widths and gettext octal escapes are uncertain. They retain
  fonts; lowercase UTF-16 surrogate pairs are decoded and validated.
- URI/XML/C-unescape/hex/base64/Variant decoders and aliases or line continuations can produce
  unseen glyphs. They retain fonts. Separate regressions cover bytes_to_var/Marshalls,
  PackedByteArray.decode_var, and decoder aliases/continuations.
- Input widgets can be reached through aliases or ClassDB. Those types and reflective
  instantiation retain fonts, including the independently valid ClassDB route. The review's
  class_name LineEdit example may collide with a built-in name; it is not needed as evidence.
- Cancellation can arrive after write/sync but before rename. The flag is checked again
  immediately before descriptor-relative atomic replacement. The cancelled-input regression
  does not establish a deterministic late-cancellation race test.
- BBCode character tags and constructed tags, constructed JSON escapes, and font metadata,
  controller-name or supported-character queries produce text outside source literals. These
  retain fonts. Separate regressions cover the identified paths.
- Directory/resource names can supply unseen text. Directory/native calls retain fonts, and
  every inventoried relative filename, including harmless media, contributes case variants.
- Rust contextual lowercase and Godot simple lowercase differ for Greek sigma. Both mapping
  forms are collected. Official Godot confirmed ΟΣ becomes οσ, and the fixture covers οσς.
- A call-parenthesis gate did not cover native property getters or operator/index dispatch.
  Only literal-data GDScript declarations with a bounded native base list are now eligible;
  all functions, property/index expressions and executable code retain fonts. Unknown native
  serialized classes, autoload/UID paths and references outside the admitted inventory also
  retain fonts. Most scripted projects consequently see no savings.
- A serialized header regex stopped at a quoted `]`, hiding native types or external paths.
  The parser now handles quoted delimiters and retains fonts for unmatched headers. Separate
  regressions cover both counterexamples.
- Official Godot accepts duplicate header attributes, with the final value winning.
  Exact type/path field counts reject duplicates, including mixed StringName spellings.
  The independent follow-up found no additional concrete defect.
- Official Godot accepts StringName header attributes such as type=&"FileDialog" and
  path=&"res://target.tscn". Unsupported type/path spellings retain fonts, ext_resource
  requires a recognized path, and a node may omit type only when no type field is present.

Rejected findings, with evidence:

- get_string_from_ascii([233]) producing é cannot demonstrate lost coverage because the
  shared baseline already includes Latin-1. That decoder nevertheless retains whole fonts
  under the conservative policy.
- The proposed nonexistent read-fonts outline API exists in pinned 0.46.0 and compiled.
  The actual real-CJK failure was Skera 0.9 silently dropping unsupported CFF outline tables,
  leaving cmap entries without drawable outlines. The shared helper now retains complete
  CFF/CFF2 fonts. Real CFF byte-exact fallback and supported TrueType outline/metric tests
  exercise separate paths; the latter compares actual path coordinate bits using skrifa 0.49.

- The small reviewer proposed `%c` as an omitted guard. The exact OUTSIDE regex already
  contains `%c`, and the existing `%cX` regression precedes the later metadata case that
  failed in the original-guard run. This is not an uncovered bypass. The broader property
  execution concern from that review was confirmed and fixed as described above.

## Validation

All non-client TypeScript/plugin and Go suites pass with real local Postgres. Client
TypeScript, full ESLint, Go formatting/staticcheck and documentation links pass.
Own plugin packages and the production client were built successfully (Vite 11.98s).

Initial compilation found E0282 on a closure error type; an explicit io::Result annotation
fixed it. The subsequent original-guard focused run genuinely reported 9 passed, 17 failed
assertions and one ignored. Twelve separate glyph/fallback regression classes failed as
expected, along with filename/starter/generic-policy coverage and the CFF model test.
The compile error is not counted as regression evidence. Final strict-policy restoration,
new header/inventory cases, and the whole-CFF fallback pass 34 focused tests (zero failures,
one engine test ignored in the ordinary run). Disabling the CFF guard, cancellation,
no-follow read, unknown-content gate and workflow invocation produced 24 assertion failures
with ten passes and one ignore; both CFF regressions failed. Sources were restored.
Full native workspace/fmt/Clippy, fresh CLI and client/browser results are recorded below.

Official 4.7.2.stable.official.ed1daf0bf probes independently reproduced Variant/BBCode/JSON
text, directory/GLB names, supported-character queries, simple Greek case conversion and
StringName and duplicate resource-header attributes. The explicit official-engine integration
passes 1/1: a supported real-CJK TrueType subset imports, preserves requested characters and
shaped string metrics, removes an unused character, and the original CFF still imports with
its requested glyph. The TrueType fixture reproducibly derives actual Noto CFF outlines with
FontTools 4.68.0 (Python 3.12); SHA-256 bd0e4fd1c77018417d7204b4d486581315837c021aac80161aad593450271159.
It preserves cmap/layout/metrics and renames the family. The adjacent generator and OFL
record provenance. Earlier temporary partial-CFF passthrough experiments are diagnostic only;
no such assembly remains in the final implementation.
No real engine web export, rendered-pixel or physical-phone proof is established. The CJK
font carries its adjacent OFL; pinned starter test references carry attribution. No production
Gear Zero writes were made.

```sh
CADRE_GODOT_FONT_TEST_ENGINE=/path/to/Godot cargo test --manifest-path crates/Cargo.toml \
  -p cadred --lib official_godot_imports_and_shapes_subset_with_original_metrics \
  --locked -- --ignored --nocapture
```

## Final follow-up review

The same independent fresh Codex reviewer inspected the complete final CFF guard/caller
and regression artifact, then the fixture generator, CFF exact/report test, official
import/metrics test and actual supported-outline test. No additional concrete defect was
identified. The actual-path test compares stable glyph IDs, exact unhinted path command
and coordinate bits and advance widths; a final explicit nonempty-path assertion rules
out empty-glyph equality. Smaller output and removed unused coverage rule out unchanged
copy vacuity. That final assertion passes the restored focused run (34/0, one ignore),
and the official integration separately passes 1/1. Reviewers ran no builds or tests.

The branch stacks solely on repaired slim-export commit
13253410ef150a30b7ba5dd403cc880ca95ef578. The static shared helper's original CFF issue is
fixed in that parent; this follow-up moves and reuses it without a second implementation.

## Complete native floor

The full workspace run used a freshly built real Go relay and completed all 171 targets:
5,302 passed, one failed, 51 ignored. The sole failure was unchanged
`cadre-forwarder/tests/relay_grantee.rs`'s
`a_withdrawal_is_seen_even_when_the_owner_lookup_is_concealed` (line 488, grant count
four versus three in the outage assertion). There is no forwarder diff against the
repaired parent, whose full 5,274-test run passed. The affected whole relay-grantee
file passes 12/12 on retry. The cause is not established; the original full run is
not described as wholly green. Logs are retained separately from the retry.

All final font-focused tests pass 34/0 (one engine ignore), with the explicit official
Godot integration separately 1/1. Workspace/Tauri format checks, both all-target/all-feature
Clippy checks with warnings denied and third-party notices pass. Clippy initially rejected
a direct `std::process::Command::new` in the ignored engine test; it now uses the required
`cadre_process::command` to prevent macOS child socket inheritance (#1526). After that
test-only repair, focused tests and the explicit official integration pass again.

The final exact CLI build passes and is copied separately for daemon-backed browser
checks; no Rust source is newer than that binary. All 17 original owned plugin module
directories are restored and verified. The native lease is released to the film lane.
Browser/client evidence follows below.

## Client and browser floor

The final client suite passes all 572 files: 8,230 tests passed and 32 skipped. Own
production client output was rebuilt at stable feature commit
`d08b3c4d32a7ad04793e2b2cd7953bea8b5b9b47` (Vite 14.39s), and every daemon-backed
check used the separately copied exact tested-source CLI. The full Chromium run
reported 1,130 passed, one failed and five skipped in 11.7 minutes. Its sole failure
was the unchanged Git-panel Codex change-row case. The retained trace establishes
that the one-shot summary-button `isVisible()` returned false, skipping the click;
the failure snapshot later shows the closed summary.

The exact already independently reviewed readiness patch from
`29d58d16b84f2591c291163a07f935d256f40df3` is reused: await the summary button before
clicking it. All row/review assertions remain. The entire Git-panel file passes 17/17
with that test-only correction; no product code changes. The original broad result
is retained, not described as an entirely green corrected broad run. Failure artifacts
were copied before further Playwright invocations. Production app-boot/CSP whole files
pass 32 with one skip. The separate timing project (`--no-deps`, one worker) passes
1/1 at 11.4 ms per title frame (30 ms ceiling). Targeted test-file ESLint and the final
documentation-link check pass (331 Markdown files).

Setup attempts are distinct from product results. The initial client attempt had
8,229 passes, 32 skips and one build-version failure because the implementation commit
landed after Vitest captured its revision define but before its HEAD assertion. The
branch stayed fixed for the subsequent fully green client run. The early broad attempt
was stopped while refreshing production output: 107 passed, four interrupted and 1,025
not run. A timing invocation without `--no-deps` began rerunning Chromium prerequisites;
it was stopped after 31 passes and is excluded from timing proof. All such logs are
preserved separately from the final targeted results.

All own browser/Vite processes are stopped, port 3294 is free, and the browser lease
is explicitly handed to the film lane. The existing interactive development pair
remains running. No production Gear Zero writes, real Godot web export, rendered-pixel
or physical-phone proof is claimed. CFF/CFF2 fonts and ordinary scripted projects
remain conservative whole-font fallbacks.

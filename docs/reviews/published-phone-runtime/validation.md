# Published phone-runtime validation

Base: authored-save evidence PR #1650, core
`872aa39486393e1eed49d73e0be067d53d22b01f`; unchanged plugin pin
`b143925158101e968b72e66096b92b36a8bfc20f`. The independent source audit and intended
contract are recorded in [design.md](design.md). This PR changes only captured
export bytes, the shared conservative scanner, tests and current documentation.
It leaves native preview/playtest implementation and authored save APIs alone.

## Completed checks

- Deterministic runtime source: 12/12 Node cases pass, including 120→60,144→72,
  unchanged 60/90/100 Hz and fine-pointer clocks, matching timestamp cohorts,
  cancellation across a skipped frame (including native numeric-string/object
  coercion), recalibration and native-clock exclusions.
- Meaningful mutation: changing the fast-frame threshold to zero makes the
  120/144 Hz cases fail in the original 11-case suite. Removing cancellation
  coercion separately fails the added regressions; the restored final suite
  passes all 12. The ordinary client test suite
  invokes this same Node contract; its focused Vitest entry also passes.
- Full monorepo TypeScript lint and typecheck pass. Strict standalone typing of
  both native Playwright configs/specs and documentation links pass. Production
  client build and Go lint pass. Actual-Postgres uncached API tests pass; the
  first full non-client TypeScript/plugin run failed one unchanged
  unreal-datatable delete-row assertion; its entire package retry passed 15/15.
  The plugin gitlink and source tree are unchanged. That test uses a unique
  fixture but fixed 50 ms waits around asynchronous write/read/render work, and
  optional `query?.click()` can silently miss a button not rendered yet. This is
  a timing-sensitive hypothesis, not a proven root cause. The original failure
  is retained; the complete non-client TypeScript/plugin retry then passed.
- Own worktree dependencies, adapter/transport/crypto/protocol outputs and plugin
  packages were built; no other worktree's JS output was used.
- Native export regression suite: 39/39; shared scanner: 7/7; fresh immutable CLI
  and all-target/all-feature cadred Clippy pass. Initial test-helper compilation
  used the old ZIP-name API; it was corrected before verification. That failed
  compile was not counted as a successful mutation.
- The charset guard was falsified: disabling it fails the new encoding-boundary
  assertion; restoring it passes the full focused native/scanner suites.
- Native-produced Chromium/WebKit phone cases: 8/8 in 4.8s, covering static/slim,
  early installation, window taps, CSS override, simulated frame rates and native
  clock exclusion. The preceding authored-save regression also passes 4/4 in 6.3s.
  Four 390×844 screenshots were inspected: [static Chromium](static-chromium.png),
  [slim Chromium](slim-chromium.png), [static WebKit](static-webkit.png), and
  [slim WebKit](slim-webkit.png). The window-tap result is readable without clipping.
- Full real-relay Rust workspace retry: 5,324 passed, zero failed and 51 ignored
  across 171 suite reports. Live relay tests used a freshly built Go relay;
  `CADRE_LIVE_RELAY=skip` was not used.
- Full Rust lint passes: both workspace and Tauri format checks plus
  all-target/all-feature Clippy with warnings denied. Tauri noted the checkout's
  empty sidecar placeholder; this was lint, not a packaged-app verification.
- Complete client retry: 573 files passed; 8,231 tests passed and 33 skipped in
  189.69s, with an exact fresh immutable CLI and explicit two-fork bounds.
  CLI SHA-256:
  `9ac0c6186c77faa481cfeb4657c6da00fe3fef40291d6f8e45453517c571658b`;
  the final recency check found no newer Rust source.
- Complete application Chromium project: 1,134 passed and five skipped in 11.7m,
  using four workers, its own port, own worktree outputs and the same immutable
  fresh CLI. The separate timing project passed 1/1 in 22.3s at 10.7 ms per title
  frame, below its 30 ms ceiling, with other browser/client runs held.

## Broad-run failures and retries

The initial real-relay Rust workspace completed with 5,323 passing tests, one
failure and 51 ignored cases. The unchanged forwarder test
`a_withdrawn_relay_offer_rotates_every_key` observed two relay grants where it
expected one. Inspection found that its initial wait checks only the machine
grant before sampling the count, although a session grant also arrives
asynchronously. The later assertion assumes both initial grants already existed.
The complete forwarder target retry passed 12/12, then the complete workspace
retry passed with the counts above. No forwarder change is included here.

The first client command accidentally forwarded a literal `--` before worker
options, so Vitest used its default worker count. A second invocation found that
the configured `poolOptions.forks.maxForks` also overrides `maxWorkers`. Both
processes were interrupted and replaced with explicit fork-pool bounds of two;
the interrupted runs are not counted as full-suite evidence.

The first completed two-fork client run had 8,230 passing tests, 33 skipped and
one failure in the newly added Node-contract bridge: Vite rewrote its literal
`new URL(..., import.meta.url)` into an HTTP asset URL, which `fileURLToPath`
rejected. The bridge now uses the repository's existing
`dirname(fileURLToPath(import.meta.url))` plus `resolve` idiom. The corrected bridge
passes its focused Vitest case, invoking the same Node 12/12 contract; TypeScript lint and
client typecheck also pass after the correction. The complete retry then passed
with the counts above; this failure was in test integration, not the exported runtime.

## Proof boundaries

`phone_runtime_browser_artifact_uses_exact_review_download` obtains
static/slim ZIPs through real owner-authorized `export.review`/`export.chunk`,
checking length, SHA, early HTML insertion, universal behavior without touch
layout, and untouched source. Its unique private retained artifact contains ZIP,
extracted-file and nine selected producer-source hashes. The browser test requires
that path explicitly and rejects mismatches in those nine inputs; other dependency
changes require rebuilding the producer.

The passing Chromium/WebKit proof exercises actual native-produced bytes, reads the runtime
flag from the first authored head script, taps a window-listener game, verifies an
authored CSS override, simulates 60/90/100/120/144 Hz callback intervals, and checks
fine-pointer/native-preview standdown. Deterministic intervals do not prove physical
screen rate, GPU presentation, battery, thermal behavior or iPhone Safari quirks.
No physical-phone certification, paid call, account write or publication is made.

To reproduce the native proof on macOS, run the export tests with `--nocapture`
and use the unique private directory printed as
`CADRE_PHONE_RUNTIME_ARTIFACT` for the dedicated browser suite:

```sh
node --test crates/cadred/src/game_export/phone-runtime.test.mjs
cargo test --manifest-path crates/Cargo.toml -p cadred --lib game_export:: -- --nocapture
CADRE_PHONE_RUNTIME_ARTIFACT=/path/printed/by/native/test pnpm --filter @cadre/client exec playwright test --config playwright.phone-runtime.config.ts
```

The browser proof verifies selected source hashes before serving the retained
ZIP files. Rebuild the native producer when relevant inputs change.

## Independent review

Self-review preceded an inline Claude attempt (45s timeout) and a fresh full inline
Codex attempt (120s timeout). A shorter fresh Codex pass at low effort completed
and identified two confirmed defects: insertion could move a charset declaration
beyond the first-1024-byte detection window, and synthetic cancellation did not
preserve native unsigned-integer argument coercion. Both were fixed and regression
tests added. The coercion fix was separately falsified and restored. A targeted
final review of the fixes and browser/producer proof found no further visible
defects. No finding was discarded; independent reviews are limited to supplied inline material.
A further fresh inline evidence/documentation review found no additional visible
defects in the claims or proof boundaries. At that review, the complete client and
app browser runs were still explicitly pending; subsequent results are recorded
above rather than inferred from that review.
A fresh inline review of the subsequent test-bridge correction found no visible
defects; its focused green run was supplied alongside the original failing case.
A final inline review of the completed evidence and PR description found no
additional visible defects or unsupported proof claims. All final passing counts
and retained initial failures were supplied to that reviewer.

# Hidden playtest validation

Source behavior audited at gear-zero-desktop `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`; implementation is native Cadre custody with a compiled-in browser helper. G09 protected workspaces and OAuth are outside this change.

- Final focused native `cadred web_preview` suite: 88 passed, two ignored (one existing and one explicit real-Chrome lifecycle test run separately). Includes source integrity/restart, bounded frames, source retention, kernel quota inheritance into a real child, crash interruption and transactional failure cleanup.
- Final scoped `cadred` + `cadre-process` clippy library/tests passed (22 seconds).
- Client focused bridge tests: 46 passed using resolved production Vite config with direct `test.globalSetup=[]` override; these tests do not need the daemon. Protocol built first. Two earlier invalid config attempts launched native builds and were stopped; neither is counted as verification.
- Plugin Game Preview: 54 passed. Phone Check latest panel/legacy tests: 21 passed.
- Portable compiled-in helper tests: five passed, covering complete default phase timings/named dispatch, seeded input determinism, unsupported starts, allocation deduplication/bounds and cleanup while Chrome launch is pending.
- Falsification: removed WASM identity deduplication temporarily; its regression test failed, then passed after restoration.
- Real Chrome 156.0.8078.80 helper run with shortened phases: 8.745 seconds, 13 dispatched inputs, 11 metric samples, six actual PNGs, zero recorded errors. Cooperative seed/start readback exercised. Growth stayed unavailable because duration was under 60 seconds. `native-helper-result.json` omits bulky image base64 and labels direct-helper evidence accurately.
- First Rust supervisor→helper integration test failed safely on a viewportless HTML fixture: Chrome's mobile screenshot dimensions differed from native 844×390 validation. Explicit clip alone still yielded 844×389. A minimal actual Chrome probe showed normalization to page scale 1 yields 844×390; applied once after navigation before the program. Final Rust lifecycle rerun pending.
- Focused ESLint and doc links passed before final review fixes; 347 Markdown files checked.

This evidence does not establish physical-phone performance, full GPU/process memory, temperature, battery, crash safety, paid model behavior or production account/OAuth integration. Broad workspace checks are scheduled by the coordinating agent under shared machine resource leases.

Reviewed plugin checkpoint: `352389f6` (Phone Check0.1.1, Game Preview0.1.7). Exact committed plugin version guard passed:28 changed packages all raised their versions against origin/main (prerequisite stack included).

Panel images were captured from final plugin source and visually inspected. `phone-panel.png` clearly labels a fixture with actual helper metrics/image and synthetic receipt/revision names; `preview-panel.png` shows the explicit exact-source checkbox. Both changed plugin packages built under the per-checkout package lock, then frame/service completeness guards passed. Final doc links checked 349 Markdown files; test environment gate check passed.

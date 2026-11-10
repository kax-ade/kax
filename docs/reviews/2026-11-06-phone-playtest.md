# LAN phone playtest review

G21 adds explicit, host-confirmed private IPv4 serving of the existing immutable
public game capture, a QR/link, bounded unverified browser reports, and a reviewed
unsent fix draft. It does not implement OAuth or protected workspaces.

The plugin change is paired with gear-cadre-plugins PR #44, pinned at
`5d7cfb70838d7dd275be420fa8ae15b02615d9cb`. The core stacks on G19 PR #1609.

## Independent review and triage

The author reviewed the implementation first. Claude timed out; fresh Codex CLI
sessions reviewed the backend and host/frame artifacts inline. A separate fresh
Codex agent reviewed the integrated lifecycle and final Unicode boundary fix.
Reviewers received concrete source; their reviews do not establish correctness
outside that material.

Confirmed findings, fixed and regression-tested:

- Bearerless connections could occupy the entire listener budget. Admission now
  limits each peer to eight connections and the listener to 32, with deadlines.
- A pending poll could restore credentials after Stop. The frame fences replies
  by lifecycle generation.
- A saved report could differ from the displayed live report. Separate panels
  identify the saved report; preparation requires its exact ID and unchanged
  storage through confirmation and insertion.
- Concurrent Stop and Start could reinsert a listener after Stop completed. A
  shared native lifecycle guard serializes both operations.
- Background time could inflate frame gaps; a blank iframe load and pending
  report fetch could overwrite Stopped. Visibility resets timing, and closed
  guards protect every asynchronous completion.
- UTF-16 truncation could split a surrogate or exceed the native UTF-8 limit.
  Codepoint iteration replaces lone surrogates and stops at 512 UTF-8 bytes.

The suggested missing active-chat guard was rejected after source inspection:
the selected eligible chat needs an exact mounted empty composer; insertion uses
its version and a current-authorization guard. There is no active-chat fallback
or automatic dispatch.

The post-confirmation scope guard, wrapper timing/closed/in-flight guards and
frame late-poll/report-selection guards were falsified with behavioral mutations,
then restored and verified. The final Unicode implementation was independently
re-reviewed with no further findings.

## Validation

- Native preview suite: 50 passed, one explicitly ignored real-browser proof.
  The ignored proof was separately invoked with installed Chromium and passed;
  it verifies rendered canvas bytes, callback/error reports and actual close.
  Its loopback bind is test-only, not production LAN reachability evidence.
- Host/report/shipped-wrapper tests: 21 passed. Plugin DOM tests: 19 passed.
- Eight focused packaged-frame Chromium cases passed; the final phone case was
  also repeated successfully. Link/report screenshots and the real wrapper
  canvas screenshot were inspected.
- Full client suite: 8,225 passed, 33 skipped, one ShellPanel polling failure.
  Its complete five-case file passed on an isolated retry.
- The other 33 TypeScript/Go projects passed with real Postgres configured.
  Go caching was enabled; this is not an uncached database-suite claim.
- Uncached client typecheck, full ESLint, Go lint, documentation links, plugin
  package build, production build and both Rust lint floors passed.

The full Rust workspace attempt was stopped after a bounded no-output interval
during compilation/linking; it produced no full-suite result. The broad browser
suite fails during collection because G19's image-evidence CSS import is loaded
through browser fixture modules in Node (`evidence.css?inline` package export).
Focused browser coverage is not a substitute for either incomplete broad run.

## Remaining limits

No physical phone or real LAN/firewall reachability was validated. Links use HTTP
with a bearer path, and device identities and submitted measurements are
untrusted. Browser callbacks are not GPU presentation timing; temperature,
battery, secure-context APIs and crash attribution are not measured. G21 stays
partial in the parity tracker. PRs remain drafts, without merge or auto-merge.

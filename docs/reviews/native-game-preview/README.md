# Native Game Preview review

Reference behavior was read at Gear Zero Desktop 39ae325; implementation is original.
The implementer reviewed the specification before an independent inline review.
Claude did not complete; a fresh Codex session supplied the eleven findings in
[spec-review.txt](./spec-review.txt). Each disposition follows. Historical pending statements below describe the
state at each review; final verification is recorded at the end.

1. **Immutable snapshot/TOCTOU — rejected as already provided.** `web_preview/snapshot.rs`
   owns bounded captured bytes and a revision hash; `server.rs` serves that table,
   never mutable disk paths. `snapshot/` tests in #1597 cover nofollow containment,
   symlinks, hidden/special/hardlinked entries and revision identity. This integration
   uses the same capture, not a direct directory URL. Atomic multi-file capture is
   not promised against concurrent same-user edits; checks reject observed changes.
2. **Network policy outside CSP — accepted as a limitation; guard added.** The
   immutable server restricts ordinary requests by CSP; all-frame initialization
   suppresses WebRTC/WebTransport and the native host denies permissions/new windows.
   No OS network sandbox is claimed. Actual hostile-page checks are required before
   asserting those supported-browser guards work.
3. **Owner authorization — rejected as already provided.** `router.rs::authorize`
   uses `StudioAuthorizer` for the current owner, exact project/session and pinned
   workspace; native run lookup checks context, instance and generation. The native
   `Local` separately authenticates daemon nonce/token/machine. No frame URL is used.
4. **Late lease resurrection — rejected as already provided.** `run.cancel` is
   monotonic; `Router::handle_inner` rechecks run/generation/admission after awaits;
   cancel/disable/disconnect stop the listener. Renew cannot revive a stopped run.
   Integration still must verify host cancellation independently.
5. **Native callback/teardown race — accepted.** Added explicit callback/publication
   fencing, cancellation-before-close ordering and native unique-label requirements.
   Current implementation is uncompiled and not yet runtime-verified.
6. **Incognito scope — accepted/clarified.** Fresh nonpersistent WebKit store,
   no privileged capability, denied permissions, fixed initialization guard and
   navigation confinement. No OS/browser-process memory isolation claim is made.
7. **Resource quotas — accepted as a limitation.** Added actual file/pixel/byte,
   outstanding-request and timeout bounds. CPU, memory and instruction quotas do
   not exist. Restart/reload behavior is explicit rather than a claimed recovery.
8. **Contract/schema bounds — accepted.** Spec now lists the original v1 contract,
   JSON limits, validation/error behavior and the complete input action vocabulary.
9. **Redirect/opaque navigation — accepted.** Explicit allowlist on every top-level
   navigation, immutable server without redirects, inherited CSP on served resources.
10. **Resume/restart semantics — accepted.** Stop persists public revision metadata
    in the open tab only. Play recaptures; no automatic resume/replay after teardown.
11. **Crash/race verification gaps — accepted.** Runtime checks must cover daemon
    restart/disconnect, attach expiry, close/disable/reload races and capture mutation.
    Existing #1597/#1600 filesystem/lease tests are reused but do not substitute for
    actual native integration verification.

The first implementation pass used the same independent route: Claude was
unavailable; fresh inline Codex review returned two findings in
[implementation-review.txt](./implementation-review.txt).

1. **Stale inspect publication — confirmed and fixed.** A real plugin-view test
   started inspection, hid the document and answered it afterwards. It failed
   against the prior code with the old revision rendered. Inspection now binds
   its epoch, just as start/poll/observe do. The restored test run is recorded
   below when final verification is complete.
2. **Window-close map cleanup — accepted as a bounded-lifecycle improvement.**
   Normal `drive` exits already invoke `end`; the claimed ordinary permanent leak
   was not established. Window close now also removes map capacity synchronously
   before signalling each surface, so cleanup does not depend on scheduling the
   driver. A native unit regression is added and awaits compilation. Self-review
   also removed a potential watch/map lock inversion in the callback check.

A follow-up fresh inline Codex pass after Claude again timed out reviewed the
visibility fix, native implementation, and actual WebKit fixture together.
Findings are retained in [corrections-review.txt](./corrections-review.txt).

1. **Spoofable native marker — rejected against the stated security boundary.**
   The authenticated loopback owner token is the principal, as the existing
   router comment explicitly states; the marker separates transports and is
   not executable attestation. `authorize` still requires Owner and the
   pinned context/instance/generation. A local process with the owner's
   daemon.lock token already has owner authority. Process isolation against
   that same owner is neither introduced nor claimed; G09 was deferred.
   Main-only IPC, absence of core capability for the game, and the restricted
   frame bridge protect the untrusted web content boundary.
2. **Viewport UI dispatch — rejected after reading the actual dependency.**
   Tauri 2.12.5 `Webview::{hide,show,set_position,set_size}` delegates to its
   dispatcher; tauri-runtime-wry 2.12.3 implements each with
   `context.send_user_message(Message::Webview(...))`, which marshals the
   operation through the event loop. Direct raw WKWebView snapshot APIs
   separately remain inside `with_webview` and `MainThreadMarker`.

Self-review reproduced delayed starts surviving five visibility transitions
(tab hide, tab hide/return, document hide, document hide/return, pagehide).
Each regression failed before the generation guard; all 37 host/roster/Godot
cases pass with it. Native/runtime verification remains pending.

A final native/fixture review used the same Claude timeout → fresh inline Codex
route; its two findings are preserved in [final-review.txt](./final-review.txt).

1. **Parent lookup in create — rejected against the dependency.** `create` calls
   `Manager::get_webview`, which returns the manager's webview directly, then
   calls `.window().add_child`. It does not call `get_webview_window`; only that
   latter helper tests `Window::is_webview_window`. The actual viewport path
   *did* use the latter helper and failed the first real fixture with `Host
   window closed`; changing viewport to `get_window` fixed that observed bug.
2. **Renewal ignores cancellation — rejected against the enclosing select.**
   The entire `run` future, including each awaited renewal, is one branch of
   the outer biased `tokio::select!`; `wait_stopped` is the other branch. A stop
   drops the whole in-flight run before `end`. No nested select is needed.

Self-review also corrected Serde's internally tagged unit `Reset`: a struct
variant `Reset {}` now rejects unknown fields. Desktop unit validation reached
149 passing cases. Stopping before the driver subscribes is covered by a
regression: changing `wait_for(true)` back to `changed()` fails the intended
100 ms cancellation assertion; the restored desktop suite passes.

The actual WebKit fixture successfully attached an immutable export through a
fresh isolated real daemon, read real contract state, changed the rendered
canvas through validated input, and captured game-only red/green PNGs. Pixel
checks reject the magenta host background, and the PNGs were visually inspected.
It verified denied data navigation, unavailable WebRTC, denied app/core IPC,
and teardown on explicit detach, daemon loss, and host-window close. These are
macOS runtime checks, not certification of other platforms. The deliberate
daemon-loss check uses the same `ws` implementation as the daemon suites to
avoid Node 22's built-in close/error re-entry during isolated teardown.

The first full client pass had 8,130 passing cases and 33 skips, with two
confirmed integration failures: the exact data-permission roster omitted the
new plugin and its required icon file was missing. Both were fixed; all 19
roster cases passed. The complete corrected client run passed all 557 files: 8,132 cases, with 33 existing skips.

Further self-review found that a `WebviewWindow` command argument also fails
extraction once the host contains a child WebView. Attach now accepts the source
`Webview`, checks its `main` label and records its parent window label. The
existing global `main_only` handler independently gates the source WebView.
The actual native fixture now additionally invokes attach from the main page
while the game exists, expecting the intentional duplicate-surface refusal.
This IPC regression and its deliberate old-argument mutant await the next
coordinated native build slot; they are not yet passing evidence.

The follow-up [IPC review](./ipc-review.txt), again fresh inline Codex after
Claude timed out, assessed the source-WebView argument correction, the actual
JavaScript invocation fixture, and both previous rejection dispositions.
It reported no concrete defect visible. Runtime falsification of the argument
correction still awaits the coordinated native slot.

The first packaged-frame browser run exposed a real inspection bug. Chromium
reported that the sandbox (deliberately only `allow-scripts`) blocks native form
submission before the submit listener. The source controls now use an explicit
button action and prevent/handle Enter themselves; permissions were not widened.
The Enter regression fails with the handlers removed, then all seven plugin view
cases pass restored. All three real packaged-frame Chromium workflows pass,
covering inspection without launch, fixed revision/staleness, text-only untrusted
state, binary PNG display, deliberate reload ordering, stop and narrow/wide
unavailable states. Wide/narrow screenshots were visually inspected. Native game
rendering and daemon behavior are explicit doubles in these UI scenarios; the
separate actual WebKit/real-daemon fixture provides native evidence.
[Independent form-fix review](./form-review.txt) used fresh inline Codex after
Claude timeout and found no concrete defect visible. Final typecheck passes.

The final actual command-argument falsification completed. The first attempted
mutant did not compile because a `WebviewWindow` also requires the old direct
label accessor; that was a fixture inconsistency, not regression evidence. With
the matching old accessor restored, the mutant built and actual main-page IPC
failed with `current webview is not a WebviewWindow`, at the intended assertion.
Restoring the production `Webview` argument rebuilt successfully. All 149 desktop
unit tests then passed, including the pre-subscription cancellation regression.

The full browser run passed 1,124 cases with five explicit skips, zero failures,
and no retries in 19.2 minutes. Its final timing project measured 11.2 ms per
title frame against the 30 ms ceiling. All screenshot/small JSON evidence was
preserved before deleting successful generated per-case outputs to reclaim
approximately 5 GiB; product source, native probe evidence, copied binaries and
the shared interactive app/daemon were preserved.

The first final workspace run found one additional stale roster assertion: the
installed-provenance test expected 24 total plugins after this change added the
25th. It now compares the wire roster length with the listed store length; the
separate named inventory test still verifies the exact 25-plugin roster.
[Independent correction review](./roster-review.txt), fresh inline Codex after
Claude timed out, found no concrete defect in that correction. The entire real-
relay workspace was rerun after the fix, with 5,242 passing tests, zero
failures and 50 explicit ignores across 171 test-result targets.

Both workspace and desktop formatting checks passed. Workspace and desktop
all-target/all-feature Clippy passed with warnings denied. Third-party notices
check passed, and the final CLI was freshly built and copied before relinquishing
the shared native cache. Final actual WebKit probes all passed again: baseline,
daemon loss and host-window close. They exercised the corrected main-page IPC
argument, actual game canvas input, game-only PNGs, navigation/isolation guards
and teardown against isolated real daemons.

The other TypeScript packages, plugin tests, real-Postgres Go suite, all three
lint floors, client typecheck, production build and Markdown-link checks passed.
G17 remains partial: this ships a macOS native player for frozen static HTML;
trusted builds/Vite and hidden automated playtests remain separate work. No
Windows/Linux native result or OS-level resource/network isolation is claimed.

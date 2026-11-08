# Native game preview and optional player

G17 continues #1597 and #1600. This implementation uses the frozen static export
and owner-local custody router to deliver a real game player, rather than an
iframe receiving a bearer address. The reference is Gear Zero Desktop's documented
Live behavior at 39ae325. No reference implementation is copied.

## Product flow

The disabled-by-default Game Preview plugin opens in a project or session. The
person names a relative built-output directory and HTML entry, inspects its
bounded public capture, then explicitly chooses Play. A native child WebView
renders that exact revision. The controls show starting, ready, stopped, failed,
source-changed and unavailable states. Reload explicitly stops the old run and
captures again; a poll never silently changes the shown version. The plugin
never gets the bearer URL, native WebView label or arbitrary evaluation API.

The host validates the current owner-local project/session and clips the native
surface to the plugin's own visible stage, hiding it beneath menus and dialogs.
Closing the tab, losing the connection or permission, disabling the plugin,
closing the window, or failing the host heartbeat stops its run. Hidden live
surfaces stop rendering and producing sound; returning requires an explicit
resume where generic game suspension cannot be guaranteed. Another tab cannot
move, inspect, control, capture or stop that native surface.

A static export runs no install script, build hook or Vite process. A later
explicit trust/build workflow is still required for development servers. G17 is
not complete until that workflow and automated hidden playtests are implemented;
this player is its next usable integration, not a claim that those exist.

## Native boundary

Tauri's main WebView alone can issue app commands. The native process obtains
its address through an independently authenticated local daemon connection,
using the existing identity/nonce/token protocol. No native command accepts a
preview URL, arbitrary script, source-file path or WebView label. Parameters bind machine, context, instance and
run; each asynchronous step rechecks its current lifecycle generation.

Each game is a separate incognito WebView with no core capability, a unique
label and no privileged plugin API. It denies permission requests, downloads,
new windows and top-level navigation away from its exact frozen entry (fragments
are allowed). Existing HTTP CSP confines assets and connections to the frozen
loopback origin. The game is untrusted even when its owner wrote it.

The host keeps the dedicated daemon connection and renews the ten-second lease
while the native surface is alive; games and plugin polls cannot renew it.
Attachment failure stops the owned run. Host detach is idempotent. Pending
attachments cannot publish a native child after teardown. Native commands
serialize operations and never hold a global view mutex across a daemon await.

## Game observations

Ordinary games can be played without implementing a contract. A small original
versioned `window.cadreGame` contract optionally provides JSON state and bounded
input actions. State is game output, never verified success. Fixed native scripts
call only named contract methods with serialized bounded values; no user script
is evaluated. Missing, malformed, oversized or stalled contracts report clear
unsupported/error states and do not invent readiness or a passing playtest.

A page load means only that navigation finished. Readiness additionally records
whether nonzero canvas dimensions or nonempty page text are present; contract readiness is recorded
separately. Native game-only snapshots use WebKit's snapshot API, not desktop or
host capture. Dimensions, PNG size, evaluation size and outstanding requests are
bounded. Input targets this run's game surface or its explicit contract only.
These seams later support G18-G21 and G32; they do not claim deterministic time,
real-phone performance, LAN sharing or judged evidence.

## Verification

Test daemon service registration and real owner-local routing; hostile bridge
payloads, tab/context changes and delayed attachment; native navigation and OS
permission denials; exact game-only snapshot pixels and input; source-change
hints and explicit revision reload; actual native child custom/core IPC denial;
stop/close/permission-loss/disable/lease teardown. Remove each material safeguard
and require a behavioral assertion failure before restoring it.

Render the optional plugin at wide and narrow sizes with truthful unavailable
states. Use the repository's full local suites and independent review, recording
platform, browser and runtime limitations. Never use a frontend mock as evidence
that a native game actually ran. No real project, account or game is used for
verification; keep the shared interactive development pair intact.

## Concrete contract and limits

The optional contract is original to Cadre: `version: 1`, boolean `ready`, synchronous
`state(): JSON`, and optional synchronous `input(action)`. A page without it reports
`contract: unavailable`, with null contract readiness and state. A page load and
nonempty canvas/content are observations, never a successful playtest verdict.
State copies permit null, booleans, finite numbers, strings up to 4,096 code units,
128 members per object/array, depth eight, and 1,024 visited nodes. Keys are sorted;
cycles, unsupported types, thrown getters and excessive output are errors. Final
serialized state is capped at 61,440 bytes (leaving room for bridge metadata). Native evaluation times out after two
seconds and tears down the surface; this deadline does not interrupt page JavaScript
inside WebKit before teardown.

Contract input accepts one to 32 actions: `key` (ASCII alphanumeric or ArrowUp,
ArrowDown, ArrowLeft, ArrowRight, Enter, Escape, Space, plus boolean `pressed`),
`pointer` (`down|up|move`, finite normalized x/y in [0,1], button 0..2), or `reset`.
Unknown fields and keys are rejected before evaluation. These are explicit game
contract calls; they do not produce trusted OS keyboard or pointer events.

Native game-only snapshots bound the requested bitmap to 1,024 logical points on
either axis; the encoded image must have no axis over 2,048 pixels and no PNG over
4 MiB. One observation, input or snapshot request may be outstanding per surface;
snapshot timeout is three seconds. Native child dimensions are capped at 2,048
logical points per axis and the host admits four surfaces. The earlier frozen
capture budget remains 4,096 files, 128 MiB per file and 256 MiB total (see `snapshot.rs`).
No CPU, memory, audio-rate or JavaScript instruction quota is provided. Resource
exhaustion or a failed WebKit process requires stopping/reloading; runs are not
replayed after a desktop/daemon restart. An unresponsive daemon connection expires
the existing ten-second lease; native attach/load renews it while loading.

Every top-level destination, including redirects and opaque schemes, must equal
the exact entry URL after removing its fragment. HTTP subresources come only from
the immutable captured table: its server returns no redirects and supplies CSP
that blocks frames, objects, forms and non-origin ordinary requests. Each native
view uses a fresh nonpersistent WebKit store, denies OS permission requests,
downloads and new windows, and installs an immutable pre-page guard for WebRTC,
WebTransport and browser convenience APIs. The guard must be observed successfully
before attachment is reported ready. This is a WebKit isolation boundary with CSP;
it is **not an OS network sandbox** or a guarantee against a browser exploit.
The player must not accept secrets in a public output tree.

Lifecycle cancellation precedes view close and removes its run from the native
map. Queued creation, evaluation, snapshot completion and public replies recheck
the exact surface object; labels are never reused. Temporary menu occlusion hides
only; an unobserved tab/document stops the run. Stopped revision metadata remains
visible in that tab. Play captures again; nothing auto-resumes after failure,
permission loss, reload or restart. A delayed failure from an old surface cannot
replace the current run's state. The service retains the previously reviewed
owner, context, pinned-root and generation authorization checks from #1600.

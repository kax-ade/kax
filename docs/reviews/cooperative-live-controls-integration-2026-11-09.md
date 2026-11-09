# Cooperative Live Controls Integration Review

Parent PR #1608 author 46397a50 was integrated onto main 216fb584 in
an isolated worktree, paired with plugin PR #40. The implementation was
self-reviewed, then reviewed by fresh inline Codex native/runtime sessions.
Claude was unavailable, so the repository's fresh-session fallback was used.
Independent reviewers read complete pasted sources and ran no tools or tests.

Confirmed native and fixed-script findings:

- Cancelling an IPC waiter released the request semaphore while WebKit could
  still execute. A spawned task now owns both the permit and full operation
  until callback completion or timeout, including describe/sequence/apply.
  A real async cancellation regression failed before the correction.
- An abandoned attachment waiter left its independently spawned driver alive.
  A Drop guard now stops and removes the native surface on cancellation or
  readiness failure. It disarms only after confirmed success. Two attachment
  regressions failed before correction; the independent correction review
  found no further concrete defect.
- Game apply code could mutate the command used to validate receipt identity.
  The game now receives a copy, preserving host-owned command identity.
- JavaScript UTF-16 length did not match the Rust UTF-8 byte ceiling, and only
  the pre-apply descriptor was bounded. UTF-8 response and before/after
  descriptor budgets now agree. Three fixed-script regressions failed before
  correction; all eight controls-script cases passed restored.

Post-apply descriptor growth can occur after an effect. Its error means
unknown completion, not rollback or prevention; no automatic retry follows.

The conditional caller-authentication finding was rejected against actual
source: main.rs routes commands through host_ipc::main_only, host_ipc rejects
every non-main WebView, and the capability names only webviews:["main"].
The reviewer accepted that evidence. No game privilege expansion was needed.

All four plugin findings were confirmed: hidden-document Live response
publication, reload after a still-running Stop, moments from failed steps,
and non-enumerable array data. Five new regressions failed before fixes;
the restored 50 plugin tests, strict view TypeScript and four-file ESLint
passed. The plugin correction review found no further defect.

Windows desktop binary unit tests passed 159 cases. These exercise policy
and platform-independent cancellation helpers, not the macOS native module.
The macOS cross-check stopped before product compilation because cc-rs could
not find `cc`. Changed macOS Tauri callsites therefore remain without a new
compile or runtime check here. Historical author WebKit measurements in
cooperative-live-controls/ are historical evidence only; browser fixtures
use explicit native/service doubles and do not establish actual gameplay.

The final integration includes main 35635e5b and pins merged plugin #40 at
e84bf758. Its tree is identical to reviewed, signed plugin commit 7b212aa6.
The independent main-integration pass found no further concrete defect.

Final validation on Windows:

- Chromium: 1,225 passed, one intentional CSP skip, no failures or unrun cases.
  Separate timing project: one passed, 16.9 ms per title frame (30 ms ceiling).
  Focused packaged workflows: six passed with explicit native/daemon doubles.
  Live screenshots at 390 and 1,280 pixels were inspected for legibility and
  overflow; the native surface is intentionally a blank fixture, not gameplay.
- Rust workspace: 5,316 passed, zero failed, 60 ignored, using the built real
  Go relay. Own CLI build, all-target/all-feature Clippy, and both Rust trees'
  formatting checks passed. Windows Tauri: 159 unit and seven policy tests,
  with all-target/all-feature Clippy passed.
- Client: 8,425 passed, 32 skipped; aggregate failed on the existing macOS icon
  helper parser suite on Windows. Other packages: 24 commands passed, seven
  failed on Windows symlink/path/line-ending fixtures, Zero Sync token styling,
  Godot skills, and the Go loadgen zero-median assertion. Postgres-backed Go
  database, registry and relay suites passed. These aggregates remain red.
- Frozen install, prerequisite/plugin builds, plugin version check against
  exact merged base e3f25eb6, TypeScript typecheck/lint, Go lint, production
  frontend, development desktop build and notices checks passed.
- Doc links retain 158 inherited CRLF anchor failures. A diagnostic using the
  same parser with line endings normalized passed all four changed current
  docs (README, install, known limitations and user guide). The aggregate is red.

No new macOS compile/runtime or live gameplay claim follows from these checks.

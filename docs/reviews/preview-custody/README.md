# Native preview custody prerequisite review

Scope: unregistered macOS web-preview service custody, descriptor authorization,
bounded source-change hints, shared native daemon client and child IPC isolation.
No native game surface or plugin is registered; G17 remains incomplete.

Self-review preceded each independent pass. Claude timed out after 60 seconds;
fresh inline Codex reviews then inspected only the supplied artifacts and ran no
commands or tests. Their conclusions do not extend beyond that material.

The [first pass](custody.txt) produced three findings:

1. **Integration requirement accepted; proposed atomicity rejected.** Capture
   itself deliberately accepts an already-authorized handle. The new router
   reauthorizes the exact handle before capture, after the copy before publication,
   and on native attach/renew. It also fences owner/context/connection/generation.
   A short-lived token would not make arbitrary same-user renames or permission
   changes atomic with filesystem I/O. The documentation states decision-point
   authorization and does not claim an OS sandbox or atomic revocation.
2. **Confirmed limitation; request deadline and bounds added.** Regular-file
   syscalls cannot be interrupted by an atomic flag. Open/copy/check jobs retain
   one of two permits until they actually exit; waiting requests have a 15-second
   deadline and discarded copies cannot publish late. Two stuck kernel calls can
   leave this service busy until storage recovery or daemon restart. This is
   documented rather than described as bounded syscall execution or recovery.
3. **Rejected against the pinned Tauri 2.12.5 API.**
   `ipc/capability_builder.rs` implements `RuntimeCapability for T: AsRef<str>`;
   `build()` parses that string as a `CapabilityFile`. The probe's JSON string
   is supported. Final compilation and actual native negative controls passed.

The [router pass](router.txt) produced four findings:

1. **Rejected against mutex ordering.** Start holds `runs` from its final
   admission/generation checks through insertion. Disconnect marks pending work
   before acquiring `runs`, then cancels all matching published runs. Disable
   updates generation before acquiring `runs` and cancels all runs. If either
   starts after the last check, it must acquire the same mutex after insertion
   and cancels the newly inserted run; if it completed before the check, that
   check rejects publication. Native attach uses the same ordering.
2. **Rejected against the transport lifecycle.** Local
   `cadre-transport/src/server.rs` dispatches `host.handle` synchronously in its
   per-socket read loop and invokes `host.on_disconnect` after leaving that loop.
   `cadred/src/host.rs` synchronously invokes `service.handle_authorized` before
   spawning its returned Future. The router registers admission during that
   synchronous call, including unpolled work. It receives no new local dispatch
   after that connection's disconnect. Relay calls are refused. Persistent closed-ID
   tombstones would add unbounded state without closing a reachable route.
3. **Confirmed and fixed.** An unbound native-marked caller whose role was
   refused could cancel the owner's run. Authorization failure now cancels only
   an already-bound owner/native connection's run. The regression explicitly
   gives an unbound native-marked caller collaborator access and requires the
   owner's preview to remain running; bound permission loss still stops it.
4. **Confirmed bounded failure mode; documented.** This is the same stuck-syscall
   limitation as first-pass finding 2. Restarting a worker thread does not cancel
   its kernel call. This prerequisite retains a strict two-job bound and documents
   the recovery limit; a subprocess I/O worker would be separate work.

Self-review also added a final session-anchor check after asynchronous authorization,
bounded pending admissions at 32, moved the workspace open into the bounded
blocking job, and implemented service cancellation before a Future is polled.

Final native evidence is recorded below. These checkpoints describe the review
sequence; all deliberate source mutations were restored before the full run.

The [correction pass](followup.txt) found two further defects, both confirmed
and fixed in source:

1. Poll previously updated stale state after awaiting a source scan without
   checking connection, generation or pinned authorization again. The scan now
   returns observations; poll reauthorizes and checks admission/generation before
   publishing them under the lifecycle mutex. Deterministic barriers cover
   disconnect, disable and role revocation after the scan.
2. Start previously authorized before awaiting listener creation. It now
   reauthorizes the pinned handle after that await, before publication. Failure
   drops the unpublished preview. A deterministic barrier revokes the owner
   after listener creation and requires no published run.

These regressions passed, and their deliberate guard removals failed at the
intended assertions before restoration.

The final correction retry timed out after 240 seconds. A fresh inline Codex
retry at low reasoning effort completed; its [four findings](bounded-correction.txt)
were triaged against the source:

1. **Rejected against mutex ordering.** The disconnect callback cannot finish
   while publication owns `runs`. It marks pending admissions first, then locks
   `runs` and visits the newly inserted run before returning. The assertion that
   it visits only preexisting runs overlooks the shared mutex and actual ordering.
2. **Rejected; documentation clarified.** A saturated job budget deliberately
   responds busy immediately. The 15-second deadline bounds waiting for an
   already-admitted job; there is no promise to queue for a permit. Authorization
   now shares the retained two-job budget and its deadline, including synchronous
   descriptor metadata and asynchronous policy filesystem resolution.
3. **Rejected for the stated unpolled scenario.** A cancellation notified before
   first poll is selected by the biased outer select before `answer` is polled.
   A Future cannot be concurrently dropped while its exclusive poll executes.
   Notification racing the final synchronous publication is cooperative best
   effort, linearized at the final check; it is not an atomic OS abort guarantee.
   Disconnect/disable still use the shared lifecycle mutex and cancel published
   runs. The real service-Future regression covers pre-poll notifications.
4. **Confirmed and fixed.** Stop/detach now recheck admission, generation and
   current owner role after awaiting HTTP shutdown. Deterministic barriers cover
   both methods with disconnect, disable and role revocation during shutdown.

Self-review also moved policy resolution into retained bounded workers, and
keeps a valid bound run alive when authorization cannot acquire a busy job slot.
The restored native checks and negative controls subsequently passed as recorded below.

A [fresh final correction review](final-corrections.txt) at low reasoning effort
found no concrete defect visible in the supplied final router, cancellation
watcher and race tests. It ran no commands or tests. This includes the stop/detach
fix, retained authorization jobs, busy handling and both cancellation flags.

Nonnative verification: production client build, all workspace typechecks,
all non-client JavaScript suites, full uncached Go suite against real Postgres,
TypeScript/Go lint and documentation links passed. The first client build failed
because workspace dependency distributions were absent; building those dependency
packages resolved it without a source change.

Final native verification:

- The full restored Rust workspace with the real Go relay passed: **5,242 tests,
  50 ignored**. The focused web-preview run passed 43 tests; pinned-workspace
  authorization passed five (four new and one existing).
- All **13 deliberate safeguard mutations** failed at their intended assertions,
  with no compilation-error substitutes; source was restored before the full run.
- Tauri unit tests passed **144 tests**. Initial compilation exposed a non-Send
  shared borrow in the extracted native helper's close method; using its existing
  exclusive mutable owner fixed that error. No connection or credential behavior
  changed.
- The actual macOS WebKit fixture passed with the host allowed and the child
  denied both custom and core commands, with exactly one secret read. Removing
  the app guard failed with `child reached custom app command`; restoring a
  broad window capability failed with `child inherited window capability`.
  The fixture gives its generated handler an explicit type and retries evaluations
  discarded during initial navigation, retaining the overall 15-second deadline.
- A fresh normal CLI was built and copied; every Rust/Cargo input was checked
  older than that binary before running the client suite.
- The full client run passed **8,115 tests, 32 skipped**, with two failures:
  Transcript's held-back-round test timed out at five seconds and convert's
  performance ratio was 31.76 against a threshold of 24. Both complete affected
  files passed their isolated retry (**105 tests**) without source changes.
  The original failed run is retained; a retry does not make it a clean full run.

All three lint floors passed, including Rust workspace and Tauri examples with
all features. Third-party notices and documentation links passed.

The [native follow-up review](native-corrections.txt), using fresh inline Codex
after another Claude timeout, found one confirmed cancellation cleanup defect
in the extracted helper: dropping a pending call skipped removal of its reply
sender. A regression exercising the real call future failed at its intended
empty-map assertion. A drop guard now releases it on cancellation, normal reply,
timeout or error. The complete Tauri suite and Rust lint passed after the fix.
The [fresh correction review](native-cancellation.txt) found no concrete defect
visible in the supplied final helper and regression. No findings were dropped.

The complete browser run against the verified fresh CLI passed **1,121 tests,
5 skipped** across 1,126 cases in 13.4 minutes, using Node 22, three workers and
zero retries. The dependent timing case passed at **10.6 ms per title frame**
against its 30 ms ceiling. No browser retries or source changes were needed.

CI limitation: the Windows Tauri job failed before compilation because its
runner could not find `pwsh`, followed by an invalid Windows PowerShell working
directory. Local macOS Tauri unit tests and all-feature/example Clippy passed;
that failed CI job supplies no Windows compilation evidence. This remains an unregistered prerequisite;
no user-facing game surface or plugin is implemented.

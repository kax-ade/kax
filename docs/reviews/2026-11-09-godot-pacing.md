# G18: authored Godot pacing measurements

This slice implements explicit cooperative Godot pacing in Game Preview for
#1580. It is stacked on core `abc7c47cbab4dd9b90a5a3624b19237cc6f7c1fe`
and plugin `32a555fa36de27e8d83ad077a22edcb2d460d257` (the persistent
tuning stack). The plugin version is `0.1.6`. Protected workspaces (G09)
remain deferred, and OAuth is owned elsewhere.

The behavior reference was Gear Zero desktop commit
`39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`. The Cadre capture, execution,
custody and UI implementation were independently authored for this repository.

## Execution and evidence boundary

Reading `data/pace.json`, or the `public/data/pace.json` fallback, captures
data without running project code. A separate host confirmation names the
folder and exact captured revision. The daemon rejects a changed capture.
Execution requires the local Mac owner, exact frame/connection/generation,
an official stable Godot 4.7 editor, the project's `pace_bot.gd`, and its
`Pace` autoload. A confirmation expires after 90 seconds.

Each of the busy, normal and casual profiles starts from a separate new
materialization of the captured bytes. The runner supplies seed 123,
`Pace.step = 1 / 60`, fixed 60 fps and at most 600 simulated seconds per
profile. The project bot reports marks; comparison with an authored target
uses a 20% tolerance. Untimed moments are unknown, including when no mark
exists. No outcome is fabricated after failure or incomplete output.

This is **not an OS sandbox**. Godot imports and executes scripts with the
owner's file and network access. The source capture uses the existing pinned
file traversal: no symlinks, hardlinks, special files or dependency trees;
hidden entries are excluded; at most 4,096 files and 256 MiB are captured.
The captured revision identifies copied bytes rather than an atomic view of
the mutable filesystem.

One measurement can execute at a time. The initial admission is bounded by
15 seconds and execution plus final successful authorization shares one
90 second deadline. The managed process has a 30 second CPU limit, a 16 MiB
per-file output limit, 256 file descriptors and independently bounded 1 MiB
stdout/stderr streams. HOME, TMPDIR and XDG directories are private, with
the environment cleared and PATH restricted to `/usr/bin:/bin`.

Cancellation, disconnection, plugin disablement, loss of owner role or the
10 second poll lease cancels execution independently of filesystem work.
The existing managed-child custody observes the exited leader before
killing its process group and reaping it; dropping the execution future
also kills the managed group. Detached processes are outside this custody.
There is no automatic tuning, source writeback, provider spending, registry
publication, independent play-quality judgment or device-performance claim.

## Independent review and triage

Self-review preceded independent review. The inline Claude attempt timed
out after 55 seconds, so fresh inline Codex sessions reviewed the supplied
source and context without tools or filesystem access. This is a text-only
review boundary, separate from test execution.

The initial six findings were confirmed and fixed: cancellation waiting on
authorization, disconnect publication ordering, old host polls restoring a
cancelled/replaced ID, failed polls retaining an unusable host ID, permission
loss leaving the panel measuring, and untimed missing moments being labelled
unreached. Regression coverage was added for each.

Follow-up review confirmed that explicit cancel still set its flag after
authorization, successful final publication could extend the overall wall
deadline, terminal host responses did not fence older measuring polls, and
an obsolete panel poll could replace a new measurement. These were fixed.
The review's word “indefinitely” was rejected: authorization already had a
15 second timeout. The extra delay beyond the shared deadline was real.

A further pass confirmed an old poll error could overwrite a completed
panel report before the next start. Terminal/error responses now advance
the panel generation. It also identified an internal authorization success
between periodic liveness checks. `Measurement.finish` already checked the
cancel flag before publishing results, so external disclosure after cancel
was not established. An immediate post-authorization role/generation/lease/
cancellation check and a paused-clock regression were added anyway.
The final independent pass found no further defects in these fixes.

Self-review also corrected target parsing to retain invalid/missing targets
as unknown, including valid-minutes fallback. An independent pass confirmed
present non-string `name`/`from` fields were silently defaulted; these now
refuse instead, with a native regression. These regressions passed in the
compiled focused suite after native execution recovered.

The first compile caught an unsafe hook in `cadred`, which forbids unsafe
code. The hook now lives behind a safe macOS API in the existing sanctioned
`cadre-process` crate, preserving descriptor-close hook ordering. An independent
inline pass found no defects in that change. The shared Cargo target initially
reused another worktree's stale protocol artifact; all this worktree's Rust
inputs were marked fresh before rebuilding, without changing their contents.

## Completed checks

- Plugin view and Live runtime: 48 passed.
- Host bridge: 27 passed, including confirmation refusal/expiry, stale
  authority, exact cancellation and overlapping terminal polls.
- Full client TypeScript and TypeScript lint passed; Go lint passed.
- Protocol: 594 passed; crypto: 95 passed; adapter: 160 passed, using Node 22.
- Transport: 388 passed with 11 optional Go-conformance cases initially skipped;
  those 11 then passed explicitly against the freshly built real Go relay.
  Claude host: 95 passed, 6 skipped; web: 160 passed. Protocol Go conformance
  passed separately.
- The complete Go suite passed against the isolated local UTF-8 Postgres
  database, with `GOFLAGS=-count=1` and a real `DATABASE_URL`.
- Documentation links passed.
- Meaningful mutants: bypassing confirmation fails the refusal regression;
  removing terminal panel generation advancement fails the completed-report
  regression; replacing round-relative lookup with start timing fails the
  native comparison regression. All were restored and the relevant checks passed.
- The child-resource-limit regression passed, observing the configured CPU,
  file-size and descriptor limits in the child while preserving the parent's
  limits. Its first expectation assumed 512-byte shell units; macOS `/bin/sh`
  reports the file cap in 1 KiB units, which the corrected fixture checks.

The compiled daemon-focused suite passed **75 tests**, including the explicit
official Godot 4.7.2 integration through the actual production pipeline:
busy/normal/casual marks were **1/2/4 seconds**, with early/met/late verdicts.
The bot writes a per-profile marker so reuse of a previous profile's copy
fails, and the source remained unchanged. Cancellation, process-group cleanup,
output bounds, strict descriptor validation, unknown targets and overlapping
authorization are covered. An initial cancellation fixture used a fixed
200 ms startup delay and could expire before the shell wrote its PID under
load. It now waits for the real PID before dropping custody; the rerun passed.

## Native recovery and earlier validation attempts

The broad Rust workspace run recorded 5,344 passed, 1 failed and 52 ignored
tests. Its only failure was the source convention scan for Windows console
flags: `pacing.rs` is under the macOS-only `web_preview` module, and now has
an explicit allow-list reason. The corrected scan passed both tests. This
was a failed broad run with a separately verified repair, not an entirely
green broad invocation.

The final focused native rerun passed all 75 tests after replacing test
process constructors with the workspace custody helper. Both Rust formatting
checks and workspace Clippy with all targets/features and warnings denied
passed. Clippy also caught a private self-named constructor and an async
test holding a synchronous mutex: the helper was renamed `capture_entries`,
and the disconnect regression now uses synchronous bounded polling while
holding the publication lock. A fresh inline Codex review of these changes
found no defects. Tauri Clippy with all targets/features passed, and all
153 Tauri tests passed. The final explicit CLI build then passed.

The immutable test CLI is `/tmp/cadre-godot-pacing-exact-cli`,
135,213,664 bytes, SHA-256
`8646fdd11f31a3439a71a960dae3504e00003f60e098e927f537badde0ce6497`.
A bounded `--version` invocation exited successfully and reports the build
base `abc7c47cb` (protocol 0.1.1, macOS native). Its 727-input native source
manifest is `/tmp/cadre-godot-pacing-native-source-manifest.json`, SHA-256
`b8e6c46e4f352cb57bbe371bdfca51648fc782bf7b519d115f1f86a2c452af60`.
The manifest includes external provider JSON, the staged Godot scene helper
and shared test vectors/fixtures. The four production external includes were
also found byte-for-byte in the immutable CLI. Every input was compared with
the binary timestamp before reuse. Rust inputs
are frozen at this boundary; subsequent evidence and exact plugin-pin commits
do not change the 727 recorded native inputs. The independently reviewed
Git-summary test readiness repair (#1663, original `5597c6f47`) was
cherry-picked as `ac452cc30` before the final client/browser suites. It only
changes browser test readiness; all 727 native input hashes still match the
immutable CLI. Client integration and
browser/GUI captures were still pending at this earlier boundary and could
not be inferred from the compiled focused pipeline or mocked suites.

On 2026-11-09 newly launched native programs on the shared Mac stalled in
`_dyld_start` before main. The coordinating session's read-only diagnosis
found the system syspolicy service repeatedly crashing with SIGSEGV. The
transport suite also stalled after partial green output and was stopped;
that run is incomplete. Only this task's verified process group was stopped.
No system trust/security settings or shared desktop/daemon were changed.
The same binaries subsequently started successfully without system changes;
native testing resumed. The transport suite was rerun successfully.

The browser scenarios explicitly mock the daemon/native layer. The focused
preview/pacing run passed all six tests, covering authored targets, profile
labels, confirmation ordering and the unsupported desktop state at 390 and
1280 pixels. Four light/dark host-theme screenshots were captured and visually
inspected: actions wrap at 390 pixels, the table scrolls horizontally without
root overflow, and all report columns fit at 1280 pixels. The plugin retains
its existing dark fallback inside the light host; these captures do not prove
plugin theme adaptation. Durable captures: [light 390](godot-pacing/godot-pacing-light-390.png),
[dark 390](godot-pacing/godot-pacing-dark-390.png),
[light 1280](godot-pacing/godot-pacing-light-1280.png), and
[dark 1280](godot-pacing/godot-pacing-dark-1280.png).

The first focused invocation recorded five passes and one failure because
the temporary Vite allow-list omitted the actual nested dependency directory
`zero-live-controls/node_modules`: Forbidden responses replaced the editor
WASM/font assets. The task-only overlay now allows that exact dependency
root, and the focused rerun passed. No repository/product code was changed
for this harness correction. The full client suite passed 562 files and
8,220 tests, with 32 skipped cases; its separate native JavaScript command
passed 11 tests. The production TypeScript project build and Vite build
passed. Both used the immutable CLI above, rechecking every recorded input
hash before starting. The first canonical source Chromium invocation was stopped as incomplete
with 294 passed, one skipped and 849 not run, because independent final
review found a native boundary defect requiring a new exact CLI. This run
was not a broad pass; the browser slot was immediately released to the next
agent while native repair proceeded.

The final assembled inline review identified that the runner parent processes
before its child bot, so collecting the report at frame 36,000 can omit the
bot’s exact-cap mark or completion signal. An actual official-Godot boundary
regression confirmed the defect with the original runner: the busy profile
was incorrectly capped at the exact finish tick. Deferring cap collection
to the end of that frame fixes both outcomes: busy/normal finish uncapped
at frame 36,000, and casual records its 600-second mark but remains capped
without emitting finished. All three retain the mark and compare as met.
The red and restored production-pipeline runs used official Godot, with the
restored run passing in 5.23 seconds. A fresh inline independent review
found no defects in the correction; its ended guard suppresses the deferred
callback after synchronous completion. The original CLI identity and client
results above describe the pre-repair artifact only. The corrected native, source manifest and client/browser results are recorded
below; the pre-repair invocation does not establish the final artifact.
The corrected workspace invocation passed **5,345 tests**, zero failures,
with 53 ignored cases across 172 test targets; the focused invocation
explicitly enabled both official-Godot integrations and passed **76 tests**.


## Corrected native source freeze

The reviewed implementation and exact-cap regression were committed as
`6b5bb01b6` before the final CLI build. The corrected immutable CLI is
`/tmp/cadre-godot-pacing-cap-exact-cli`, SHA-256
`86f8d7fc5f7ce2845f8f7639f2ed8a4bcee8cb90e1d924d148befb852093c12c`.
Its bounded `--version` invocation exited successfully and reports commit
`6b5bb01b6`, protocol 0.1.1 and macOS native. The 727-input corrected source
manifest is `/tmp/cadre-godot-pacing-cap-source-manifest.json`, SHA-256
`13e4ca697b93c331c9a0820bf9b0555624e49d69f75e2639e0e219cd4db46284`.
The [complete source manifest](godot-pacing/native-source-manifest.json)
is retained with local home paths redacted, SHA-256
`3e085ceb2fa19a0f3e5ed3ef5f7e36218ade413cedbb134a963ccc1fa6ff89d6`. The four external
production includes were again verified byte-for-byte
inside the CLI. This supersedes the pre-repair CLI for final validation;
the earlier artifact and incomplete browser result remain preserved.

Corrected workspace Clippy with all targets/features and warnings denied,
workspace formatting, and the final CLI build passed. Tauri source and its
native dependencies were unchanged by the cap correction; the earlier Tauri
153 tests and all-target/all-feature Clippy remain their recorded check.
The corrected CLI was used for the final client, build and browser runs.
Native sources and HEAD stayed frozen through those suites; later evidence
and exact plugin-pin commits do not change the 727 recorded native inputs.


The first corrected-CLI full client invocation recorded 8,219 passes, one
failure and 32 skips. The unchanged GIF player test expected its first red
20 ms frame immediately after the canvas appeared but observed the next
green frame. Its complete 13-case file then passed unchanged. The initial
failure is retained separately; no G18 code or test expectation was changed
for it. A full rerun against the same frozen source and CLI passed all
562 files and 8,220 tests, with 32 skips, plus the separate 11 native
JavaScript tests. The corrected production TypeScript/Vite build passed,
as did the six focused preview/pacing browser tests and all four screenshot
captures, which were reinspected and retained. The corrected canonical
Chromium invocation passed **1,141 tests**, with five skips and zero failures,
in 19.0 minutes, using two workers and no local retries. The separate isolated
timing invocation passed its one test in 22.6 seconds: **10.7 ms per title
frame**, against the test's 30 ms ceiling. The browser/client lease was
explicitly released immediately afterward, before publication work.


The [plugin source/package manifest](godot-pacing/plugin-source-manifest.json)
records all six changed plugin source files and eight generated package
files used by the final browser runs. Those source/package bytes are frozen
through the suite and checked again before the plugin commit and exact pin.


## Final publication boundary

The [validation receipts](godot-pacing/validation-results.json) retain the
commands, exit statuses, durations and immutable CLI hash for the final
client/build/browser stages, plus log hashes and the preserved first
corrected-client failure. Native sources were rehashed before every stage.
The plugin's six source files and eight generated package files were also
checked against the retained manifest before committing; no drift was found.

Plugin source commit `a95f7d2ca1f35c37f5d3a7a180c67a5663db2771` contains the exact plugin bytes used in
these runs. The core publication pins that commit. Neither the plugin commit
nor the core evidence/pin commit changes native input bytes; the corrected
CLI remains tied to implementation commit `6b5bb01b6`. This draft pair is
stacked on core #1643 and plugin #67; the plugin draft is
[#84](https://github.com/DASHUIBOJI/gear-cadre-plugins/pull/84).
Neither registry publication nor merge
or auto-merge was performed by this task.


Final evidence/PR self-review was followed by a fresh inline Codex pass.
Both findings were confirmed: describing later evidence/gitlink commits as
“Git metadata only” was too broad, so the claim now states precisely that
the 727 recorded native inputs do not change; and provisional paired-PR
references must be replaced with the actual draft links before publication
is treated as complete. No additional defects were reported. Cross-links
are verified in both final draft descriptions after both PR numbers exist.

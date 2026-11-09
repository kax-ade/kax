# Windows reply commands — 2026-11-09

This is the unsandboxed Windows follow-up to G02 in #1580. Its exact core base is
`8802823ea79d7698f81aa030116ca4cdb24841a4`; original G02 #1586 landed as
`c5bd4f80262113d7319ef1efbbcb78f9683a2534` from
`5d27d16b07ed0806d4d7b0ee8a5b6956926bff13`. The plugin gitlink remains unchanged.
G09 is deferred and OAuth is outside this work.

Gear Zero executable source was inspected at
`39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`:
`src/main/terminal-shell.ts:43–74` selects machine Git Bash, user Git Bash, then
system Windows PowerShell; `src/main/terminal-host.ts:112` owns tree cleanup.
This change carries that shell preference into native Cadre; commands remain one exact
argument to the selected shell, with no command translation or PATH/cwd executable search.

## Custody and output

The real `cadre` executable dispatches a Windows-only reply-command supervisor before
CLI parsing or runtime creation. It validates the daemon's PID and process creation time,
holds that process handle, and assigns itself to a noninheritable kill-on-close Job Object
before starting the requested shell. The parent watch terminates the job on daemon death;
normal command completion terminates it with the shell's own status. Stop uses the held
supervisor handle rather than `taskkill` or another PID lookup. Incompatible enclosing jobs
refuse before user code runs; breakaway is not enabled.

On Windows, the reaper closes the command's ConPTY master while a separate reader drains.
It resumes backpressure first and rejects pauses once console closure starts, including a failed wait that must leave the child killable. The supervisor explicitly opens the attached native console input/output handles before starting the shell; portable-pty initializes its child startup stdio handles as invalid. `ShellHandle::wait`
also awaits the reader-end notification, so completion is published after the final bytes.
The existing POSIX group custody and interactive shell choices are retained.

## Scope and validation boundary

The base already refuses Windows PTYs when `CADRE_SANDBOX=on`; this change preserves that
refusal. The default product sandbox launch therefore does not gain Windows command parity.
An explicit unsandboxed daemon is required. No sandbox-compatible stdio command runtime,
protected workspace support, OAuth, registry publication or provider generation is included.

No Windows execution host was available locally or among registered GitHub runners during
implementation. Native Windows integration tests are included and cross-checked, but their
runtime assertions remain pending. Browser Windows fixtures establish presentation and wire
behavior only; they do not establish ConPTY or Windows process cleanup.

## Windows cross-checks

- Windows GNU cross-check passed for `cadre-process` and `cadre-adapter`, then for the actual
  `cadre-cli --test reply_commands_windows` target. The latter checks the real shipped-supervisor
  tests, including shell selection, exact Unicode/metacharacters, cwd, status, input, resize,
  10,000-line final drain, Stop during startup, background-tree cleanup, daemon death, recycled
  parent refusal and real daemon reply-service result deduplication/Stop behavior.
- Native adapter PTY selection/lifecycle tests initially passed: 90. Reversing machine/user Git preference
  made the selector regression fail; restoring the implementation passed again.
- The initial Homebrew cross-check failed because that toolchain has no Windows target std.
  The successful checks used rustup's installed Windows GNU target. That newer compiler emits
  existing `fetch_update` deprecations; its `rust-objcopy` emitted an existing missing-LLVM warning
  while compiling a build script. Both cross-check commands completed successfully.

Broader suites, rendered screenshots, independent review and the default-sandbox follow-up
source audit are recorded below. This draft does not claim Windows runtime validation or
default sandbox-enabled parity.


## Default-sandbox follow-up source audit

The next implementation seam is `cadre-shell/src/bytes.rs::ShellProcess` and
`reply_commands.rs::ReplyCommands::with_spawn`, not removal of the PTY refusal.
`ReplyCommands` already injects command spawning separately from authorization, run ID
reservation, output fan-out and report deduplication. A Windows stdio implementation can
reuse those service rules and the existing `cadred::shell::shell_bytes_factory` only if it
supplies the `PtyChannel` byte/backpressure contract honestly. A plain pipe cannot offer
terminal resize, terminal echo, cursor positioning or interactive console APIs; these need
an explicit runtime capability in both service and UI rather than a successful no-op.

The established sandboxed stdio route is
`cadre-process/src/sandbox.rs::tokio_command` / `command_parts`, used by
`cadre-acp/src/process.rs::AgentProcess::spawn` with piped stdin/stdout/stderr. On Windows
that route launches the pre-runtime native broker (`sandbox/windows.rs::run_broker`),
then `windows-sandbox.mjs::main`, an authenticated named-pipe input bridge and the
sandbox-account executor. The executor already terminates its nested job when the command
exits. The follow-up must preserve this custody, account boundary, network policy and
credential environment filtering. Starting a shell through ordinary `cadre_process::command`
when sandbox mode is on would bypass those boundaries.

A concrete next change should introduce a command runtime capability such as terminal vs
stdio, including available/unavailable reason and selected shell. Author it in the Zod
protocol, regenerate Rust/Go, advertise it from the daemon and consume it in reply actions
and terminal views. Current `DaemonInfoResult` advertises vendor adapters and pathStyle,
not reply-command runtime support; pathStyle cannot establish execution support. Default
sandboxed Windows would select the stdio adapter only when sandbox readiness is satisfied,
and expose output/Stop with explicit stdin support while hiding unsupported terminal controls.
Older daemons need a conservative fallback; no capability field in this draft promises support.

The stdio implementation needs separate stdout/stderr drains with a defined merge policy,
reader completion before a result, a held child identity, startup-failure cleanup,
backpressure without blocking the service thread, and daemon-death job cleanup. Its Windows
runtime suite must execute the real broker and sandbox-account path, verify denied
filesystem/network/credential access, cancellation before and after readiness, final output,
exit status and descendant termination. Inert fake-runtime tests can prove dispatch and
refusals but cannot establish that actual sandbox isolation works. No such runtime or
capability is implemented or claimed by this draft.


## Independent review and triage

The bounded Claude inline no-tools pass timed out after 55 seconds without a result.
A fresh Codex session reviewed the supplied diff inline, without filesystem access or tests.
It reported two P2 findings, both confirmed against source: a failed Windows wait left
`exited=false`, allowing backpressure to re-pause the reader during ConPTY close; and
POSIX command launch newly required `current_exe()` unnecessarily. Console closure now
has a separate pause guard, preserving the held killer after a failed wait; executable
discovery is Windows-only. A new real-channel regression checks that closure refuses
pauses without retiring a live child's killer. The existing pause/resume test now waits
for input rather than racing an immediate-exit echo process. No findings were rejected.
The independent follow-up confirmed those corrections and the explicit child console
handles, then found a third P2: supervisor diagnostics still used its invalid stderr under
ConPTY. Confirmed and fixed: diagnostics preserve valid redirected stderr and fall back
to the attached native console otherwise. A real Windows missing-shell regression now
checks the visible diagnostic and status. The final fresh inline Codex pass found no concrete defects in the diagnostic correction,
verified redirected stderr and console fallback, and explicitly retained the Windows runtime
limitation. These were reviews of supplied text, not independent test runs. Final relevant
checks are recorded below.

A further fresh inline Codex session reviewed the final scope, evidence and source-audit
documentation. It found no concrete defects and confirmed that the unexecuted Windows
runtime tests, original broad Rust failure and pending broad browser/timing checks were
disclosed consistently. This was also a supplied-text review without tools or tests.


## Corrected focused checks

The final native PTY selection/lifecycle run passed 91 tests. Removing the new
`reader_closing` pause guard made the real-channel regression fail with
`ClosePseudoConsole must keep draining`; restoring it passed. The actual Windows CLI
integration-test target cross-check passed again after the native console handles,
supervisor diagnostic fallback and missing-shell regression were added.

The desktop production build passed after correcting required machine fields in the
Windows scenario fixture. TypeScript lint, Go lint and all repository-relative documentation
links passed. The complete Go suite passed against the isolated UTF-8 Postgres database;
object-store integration was not opted into. These are local checks; Windows runtime
execution and actual sandbox-account testing are still pending.


## Broad native and package checks

The full Rust workspace with a fresh real Go relay finished **5,401 passed, one failed,
50 ignored**. The sole failure is the unchanged ACP sandbox-policy test at
`cadre-acp/src/process.rs:359`: it expects `/var/folders/...` while policy canonicalization
returns `/private/var/folders/...` on this macOS host. An identical-source focused rerun
with a canonical `TMPDIR` passed. This does not turn the original full invocation green;
no clean-base execution comparison was performed and no unrelated ACP change was made.

Core and Tauri clippy with all targets/features and warnings denied passed. Both rustfmt
checks passed. Tauri tests passed **153** (146 shell/unit cases and seven core-bundle cases).
The complete non-client package test run passed, including protocol Go conformance.

Tauri's development sidecar placeholder overwrote `target/debug/cadre` with a zero-byte
file during its checks. That was caught before any client test used it. An explicit
`cargo build -p cadre-cli --locked` restored the actual native executable after Tauri;
an immutable copy was checked for nonzero size, executable mode, version and source
recency before client validation. The initial attempted workspace-binary probe failed
with permission denied on the empty placeholder; it is not counted as runtime evidence.

All ten focused reply-action unit cases passed. Restoring the former Windows exclusion
made the new Windows action regression fail with the missing Run button, then restoring
the implementation passed again.

## Client and rendered checks

The full client suite passed **585 files, 8,428 tests**, with **32 skipped**, using two
forks and the immutable exact-source CLI copy described above. Its SHA-256 is
`2d5130894be4838859109773cdb5a52bf89ea7fae0f3c0778c98be11f6bfb683`.
All seven focused reply-command browser cases passed, including the Windows fixture.
The standard screenshot command passed all three reply-command captures.

Four additional Windows fixture captures were opened and inspected at 1280 and 390 pixels,
in light and dark mode: [desktop light](../images/windows-reply-commands/light-1280.png),
[desktop dark](../images/windows-reply-commands/dark-1280.png),
[phone light](../images/windows-reply-commands/light-390.png), and
[phone dark](../images/windows-reply-commands/dark-390.png). They show completed output
and a running command with Stop; the capture also asserts no horizontal overflow.
These fixtures establish presentation only, not native Windows execution.

The first full Chromium invocation passed **1,196 tests**, with **five skipped**, in
**20.1 minutes**, using two workers, the immutable exact-source CLI and the already-built
plugin packages. No retries were enabled. All seven reply-command cases passed within
that broad run as well.

The separate timing project passed **one test** in **21.9 seconds**, with dependencies
disabled and one worker. Root, build-board and phone agents confirmed no competing heavy
work during that run. The measured title-frame cost was **10.9 ms**, below its **30 ms**
ceiling. Native Windows execution remains unverified, and the existing sandbox-enabled
Windows PTY refusal remains in place; these browser results do not establish either.

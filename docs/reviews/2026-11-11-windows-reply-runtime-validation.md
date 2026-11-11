# Windows reply-command runtime validation

G02's Windows implementation already has a real ConPTY integration target at
`crates/cadre-cli/tests/reply_commands_windows.rs`. The target drives the reply-command service,
the shipped `cadre` supervisor, Git Bash/PowerShell selection, output delivery, Stop, descendant
cleanup and daemon-death handling. Browser fixtures do not replace this runtime check.

The `Nightly platforms` workflow now includes the G02 source paths in its pull-request trigger and
runs the Windows job on the repository's labelled self-hosted Windows runner whenever
`SELF_HOSTED_WINDOWS=true`. The job also runs the reply-command target explicitly after the full
workspace test with `if: always()`, so a failure in another crate cannot hide whether the G02 target
was attempted. The job remains opt-in because this repository does not use a GitHub-hosted Windows
runner.

G02-C now carries the PTY bit through the Windows sandbox policy. The broker keeps a sandboxed
PTY child's stdout/stderr on the inherited ConPTY handles and forwards stdin through the existing
authenticated named pipe. The capability frame stays on the broker's private control stream; it is
never written to the user's terminal. The broker fixture test exercises both ordinary and PTY
stdio paths, including the no-leak assertion:

```text
cargo test -p cadre-cli --test sandbox_management --locked
```

The real installed sandbox runtime remains host-dependent. On a configured Windows machine, run
the focused integration target with `CADRE_SANDBOX=on` and
`CADRE_TEST_SANDBOX_PTY_RUNTIME=1`; an unconfigured machine deliberately skips that runtime-only
test instead of claiming PTY evidence it cannot provide.

The first post-change run must be green before treating the validation gap as closed. A red run is
evidence about the actual Windows host or the current source and must be recorded with its job URL;
cross-compilation and browser fixtures are insufficient evidence.

The first Windows run of PR #1701 reached the explicit target but was blocked by a pre-existing
main-branch integration gap: `ClaudeHostSession::observe_context_controls` was called from the
adapter without the Claude session implementation. The fix restores the advertised Claude context
capability tracking and bounded compaction/quota path, registers the cross-platform game-export
module, supplies the Windows Blender refusal, restores the generic owned-cancellation hook, and
updates stale default constructions. After these repairs, the local Windows host ran the actual
reply-command target with **12 passed / 0 failed** in 11.62 seconds. The daemon context-control
target also passed **5 / 5**. The remote Windows job must still rerun on the new commit before the
validation gap is considered closed.

The first rerun did not reach checkout or compilation on runner `tokyo-win-fengbo-02`: its image had
no `pwsh`, and the runner reported the configured workspace
`C:\actions-runner\_work\gear-cadre\gear-cadre` as an invalid directory. The Windows job now selects
the built-in Windows PowerShell executable explicitly. If the configured workspace remains invalid,
that is a runner registration/path failure requiring host maintenance or a hosted Windows runner;
it is not product test evidence.

The next retry reached the corrected `D:\actions-runner` workspace but the runner's PowerShell
execution policy rejected every Actions temporary script. The job now invokes Windows PowerShell
with `-ExecutionPolicy Bypass` for its own workflow scripts. This changes only the runner shell
bootstrap; it does not change the product sandbox or command policy.

Run `43073859021` then completed the explicit Windows reply target with **12 passed / 0 failed** in
11.60 seconds. The target included the real ConPTY service, PowerShell input/resize, exact output and
cwd, Stop, parent death and descendant cleanup cases. The surrounding workspace job stayed red from
unrelated cadred warning/Clippy failures and the macOS job also stayed red; those results do not
invalidate the separately green G02 target step. The target's cwd assertion now compares normalized
Windows paths and prints the captured line on a mismatch, covering runner-specific temporary path
representations.

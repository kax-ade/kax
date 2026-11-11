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

This validation does not make sandboxed Windows PTY execution available. The Windows sandbox still
uses pipe-based stdio and refuses PTY adapters; G02 therefore remains partial until that separate
capability is implemented.

The first post-change run must be green before treating the validation gap as closed. A red run is
evidence about the actual Windows host or the current source and must be recorded with its job URL;
cross-compilation and browser fixtures are insufficient evidence.

# Supported vendor CLI versions

CADRE drives the Claude Code CLI and the Codex CLI over their own protocols. Neither vendor
publishes or versions those protocols, and both have changed them without warning (#255; the
Codex approval-dialect bug in DESIGN.md §11). So "supported" means one precise thing here:
**the build the protocol contract was last measured against, or anything newer that the weekly
drift check has not yet flagged.**

| vendor | minimum supported | where the minimum comes from |
|---|---|---|
| Claude Code (`claude`) | `2.1.218` | `RECORDED_AGAINST` in `crates/cadre-adapter/src/claude/wire.rs` |
| Codex CLI (`codex`) | `0.173.0` | `RECORDED_AGAINST` in `crates/cadre-adapter/src/codex_app_server/contract.rs` |

There is no stated maximum. A newer build is the normal state, because the vendors ship weekly
and CADRE does not. `.github/workflows/vendor-drift.yml` installs `@latest` of both every Monday
and re-runs the live, credential-free contract checks against them. If a release breaks a
contract, that run goes red and files an issue titled *weekly vendor-drift check is red*. The fix
re-records the contract and raises the minimum in this table in the same commit.
`the_documented_supported_range_is_the_recorded_one` in `crates/cadre-adapter/src/version.rs`
fails the build when this table and the constants disagree.

## What happens at spawn

The first session to use a given `claude` or `codex` executable runs `--version` once. The
answer is cached until the file changes, and a `vendor_version` status line is written to the
transcript:

- **At or above the minimum:** a debug-level line naming the build. Nothing to do.
- **Below the minimum:** a warning, drawn on the transcript row itself, that names the installed
  build and the minimum and says to update. The session **still starts**. A version number cannot tell a breaking release from a
  harmless one, so CADRE warns rather than refuses. The reasoning is in the module docs of
  `crates/cadre-adapter/src/version.rs`.
- **Unreadable or unrunnable:** a warning carrying the raw output or the reason.

To check by hand:

```sh
claude --version   # e.g. "2.1.233 (Claude Code)"
codex --version    # e.g. "codex-cli 0.173.0"
```

Update with the vendor's own updater (`claude update`, or `npm install -g @openai/codex@latest`)
and start a new session. A running session keeps the binary it started with.

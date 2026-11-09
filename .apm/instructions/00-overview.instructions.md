---
description: What CADRE is, and which phases of the build are done
---
# CADRE

A multi-agent, multi-machine, multi-human control plane for Claude Code / Codex. See [DESIGN.md](./DESIGN.md) for the full architecture. Phase 1a (the engine: `@cadre/protocol`, `@cadre/adapter`, `cadred`, `@cadre/transport`, `cadre` CLI), Phase 1b (the `@cadre/client` Tauri 2 + React desktop GUI), Phase 2 (read-only mirror of human-started Claude + Codex sessions, plus take-over into a writable session), Phase 0a (relay core), Phase 0b (E2E relay forwarding + relay-mode clients), Phase 0c (relay-wide presence — relay-authenticated `verified` viewers, user online/offline, Redis-backed multi-node), Phase 3R (machine sharing — multi-human over relay: relay-stamped sender identity, multi-grantee key grants, targeted replies, enforceable share roles), Phase 4 (P2P transport — WebRTC data channels established via relay signaling with ephemeral TURN credentials, channel-bound identity, automatic re-establish, relay-only IP-privacy mode, socket.io frame forwarding retained as the reliability floor), and Phase 5 (multi-machine fan-out — machine capability advertisement, a `MultiMachineTransport` pooling one relay client per machine so one client drives sessions across many machines, capability-filtered spawn targeting, and `cadre ps`/`cadre attach`; daemon↔daemon links deferred) are built and tested end-to-end; Phase 6 (hardening / SaaS prep) onward remains at the design stage.

**Where the human-facing docs live.** [CONTRIBUTING.md](./CONTRIBUTING.md) carries the
contributor-facing parts of this file (repository layout, test suites, `CADRE_TEST_BINARY`,
e2e rules, commits, review, releases) for people who do not read agent instructions; when you
change one of those rules here, change it there too. It is in two parts: the path an outside
contributor needs (build, test, open a PR, and the rules a PR is held to) comes first, and core-team
material (the dev pair, the CI fleet, versions, releases, the project board, editing these files)
goes in its *Maintainer appendix*. User-facing behaviour is documented in
[README.md](./README.md), [docs/install.md](./docs/install.md),
[docs/user-guide.md](./docs/user-guide.md) and
[docs/known-limitations.md](./docs/known-limitations.md): a PR that changes what a user sees
updates them in the same PR. `docs/superpowers/` is dated design history, not current
documentation ([its README](./docs/superpowers/README.md)); do not rewrite an old spec to match
today's code. `pnpm check:doc-links` (CI) fails on a repo-relative link or anchor that does not
resolve.

## Editing these instructions

`CLAUDE.md` and `AGENTS.md` are **generated**. Do not edit either one — your change will be
overwritten by the next compile, silently and without a backup.

The source is `.apm/instructions/*.instructions.md`, compiled by
[microsoft/apm](https://github.com/microsoft/apm). Edit a source file, then:

```sh
apm compile -t claude,codex --force-instructions
```

`--force-instructions` is not optional. Without it, the compiler will happily leave `CLAUDE.md`
stale the moment anything creates `.claude/rules/` — it treats those as having already delivered
the content, drops them from `CLAUDE.md`, and does not say so beyond one `[i]` line. For the same
reason, do not run `apm install --target claude` in this repo.

Install the compiler with `pip install apm-cli==0.28.0` (Python ≥ 3.10) — the version CI pins in
`.github/workflows/ci.yml`. CI re-compiles and runs
`git diff --exit-code`, so committed output that disagrees with its source fails the build.

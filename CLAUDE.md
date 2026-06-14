# CADRE

A multi-agent, multi-machine, multi-human control plane for Claude Code / Codex. See [DESIGN.md](./DESIGN.md) for the full architecture. Phase 1a (the engine: `@cadre/protocol`, `@cadre/adapter`, `cadred`, `@cadre/transport`, `cadre` CLI), Phase 1b (the `@cadre/client` Tauri 2 + React desktop GUI), Phase 2 (read-only mirror of human-started Claude + Codex sessions, plus take-over into a writable session), Phase 0a (relay core), Phase 0b (E2E relay forwarding + relay-mode clients), Phase 0c (relay-wide presence — relay-authenticated `verified` viewers, user online/offline, Redis-backed multi-node), Phase 3R (machine sharing — multi-human over relay: relay-stamped sender identity, multi-grantee key grants, targeted replies, enforceable share roles), Phase 4 (P2P transport — WebRTC data channels established via relay signaling with ephemeral TURN credentials, channel-bound identity, automatic re-establish, relay-only IP-privacy mode, socket.io frame forwarding retained as the reliability floor), and Phase 5 (multi-machine fan-out — machine capability advertisement, a `MultiMachineTransport` pooling one relay client per machine so one client drives sessions across many machines, capability-filtered spawn targeting, and `cadre ps`/`cadre attach`; daemon↔daemon links deferred) are built and tested end-to-end; Phase 6 (hardening / SaaS prep) onward remains at the design stage.

## Working on the GUI (view + test it)

The desktop GUI (`@cadre/client`) renders in a Tauri webview you can't see directly. To
**view** it, run `pnpm --filter @cadre/client screenshots` and Read the PNGs in
`packages/client/screenshots/`; to **test** it, run `pnpm --filter @cadre/client test:e2e`
(headless Playwright). Scenarios live in `packages/client/src/scenarios/registry.tsx`. Full
guide: [docs/gui-dev-framework.md](./docs/gui-dev-framework.md). Use this whenever you change
the GUI — see a change render before claiming it works.

## First-time setup

This repo ships Claude Code plugins in `.claude/settings.json`. On first launch:

1. Open the project: `claude` (from the repo root).
2. Accept the **"trust this folder"** prompt — project settings only apply once trusted.
3. Approve the **plugin trust warning** when the `superpowers` and `andrej-karpathy-skills` plugins install (sourced from the `claude-plugins-official` and `karpathy-skills` marketplaces, auto-registered via `extraKnownMarketplaces`).
4. If the plugins/skills don't appear, run `/plugin` to reload, or restart `claude`.

## Plan with Claude, implement with Codex

Division of labor for development work in this repo:

- **Claude** does design, specs, implementation plans, task orchestration, and **all
  reviews** (spec-compliance and code-quality) — the superpowers workflow as usual.
- **Codex implements the code.** When executing an implementation plan, dispatch each
  coding task to Codex via the `codex` MCP server (`mcp__codex__codex`, continue threads
  with `mcp__codex__codex-reply`) instead of Claude implementer subagents, with:
  - `model: "gpt-5.5"` (Codex 5.5 — note: the `gpt-5.5-codex` id 502s on the configured
    gateway as of 2026-06-10; use `gpt-5.5`),
  - `sandbox: "danger-full-access"`, `approval-policy: "never"`, `cwd` = repo root
    (the user's `~/.codex/config.toml` sets these as defaults too — Codex must never
    block on approval prompts),
  - the same self-contained task briefing an implementer subagent would get (full task
    text from the plan, conventions, report format).
- **Fallback:** if the codex MCP is not connected or errors persistently, fall back to
  Claude implementer subagents and note the fallback in the session.
- Review loops stay with Claude: Codex's diffs get the same two-stage review before a
  task is marked complete. Commits made by/for Codex follow the same commit conventions
  below (no AI co-author trailers).

## Commit conventions

Commits follow [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<optional scope>): <short summary>

<optional body explaining the why>
```

- **type**: one of `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `build`, `ci`, `perf`, `style`.
- **scope**: the component the change touches, using the names from [DESIGN.md §4 Components](./DESIGN.md): `cadred`, `adapter`, `relay`, `desktop`, `cli`, `protocol`. Use the matching DESIGN.md section name for changes elsewhere (e.g. `transport`, `security`).
- **summary**: imperative mood, lower case, no trailing period, ≤ 72 chars.
- **body**: optional; wrap at 72 chars and explain the *why*, not the *what*. Reference the relevant DESIGN.md section (e.g. `See DESIGN.md §6`) when a commit implements or changes a documented decision.

Do **not** add Claude (or any other AI tool) as a co-author. Never append `Co-Authored-By: Claude` or any `🤖 Generated with` trailer to commit messages.

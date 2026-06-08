# CADRE

A multi-agent, multi-machine, multi-human control plane for Claude Code / Codex. See [DESIGN.md](./DESIGN.md) for the full architecture. Phase 1a (the engine: `@cadre/protocol`, `@cadre/adapter`, `cadred`, `@cadre/transport`, `cadre` CLI), Phase 1b (the `@cadre/client` Tauri 2 + React desktop GUI), and Phase 2 (read-only mirror of human-started Claude + Codex sessions, plus take-over into a writable session) are built and tested end-to-end; later phases (relay, multi-human, P2P, multi-machine) remain at the design stage.

## First-time setup

This repo ships Claude Code plugins in `.claude/settings.json`. On first launch:

1. Open the project: `claude` (from the repo root).
2. Accept the **"trust this folder"** prompt — project settings only apply once trusted.
3. Approve the **plugin trust warning** when the `superpowers` and `andrej-karpathy-skills` plugins install (sourced from the `claude-plugins-official` and `karpathy-skills` marketplaces, auto-registered via `extraKnownMarketplaces`).
4. If the plugins/skills don't appear, run `/plugin` to reload, or restart `claude`.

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

---
description: First-launch steps for the Claude Code plugins this repo ships
---
## First-time setup

This repo ships Claude Code plugins in `.claude/settings.json`. On first launch:

1. Open the project: `claude` (from the repo root).
2. Accept the **"trust this folder"** prompt — project settings only apply once trusted.
3. Approve the **plugin trust warning** when the `superpowers` and `andrej-karpathy-skills` plugins install (sourced from the `claude-plugins-official` and `karpathy-skills` marketplaces, auto-registered via `extraKnownMarketplaces`).
4. If the plugins/skills don't appear, run `/plugin` to reload, or restart `claude`.

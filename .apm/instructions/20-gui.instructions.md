---
description: How to view and test the desktop GUI, which renders in a webview you cannot see
---
## Working on the GUI (view + test it)

The desktop GUI (`@cadre/client`) renders in a Tauri webview you can't see directly. To
**view** it, run `pnpm --filter @cadre/client screenshots` and Read the PNGs in
`packages/client/screenshots/`; to **test** it, run `pnpm --filter @cadre/client test:e2e`
(headless Playwright). Scenarios live in `packages/client/src/scenarios/registry.tsx`. Full
guide: [docs/gui-dev-framework.md](./docs/gui-dev-framework.md). Use this whenever you change
the GUI — see a change render before claiming it works.

The e2e suite runs `fullyParallel`. A spec that shares mutable state across its cases — a stored
layout, a persisted setting, a restored session — must declare `test.describe.serial`, or it will
pass alone and fail beside its neighbours. Keep new spec files small for the same reason: CI
shards by file, so one 87-case file is one worker no matter how many runners are free.

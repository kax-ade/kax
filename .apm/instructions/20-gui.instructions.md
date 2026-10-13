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

**Keep one desktop dev client and one dev daemon running together.** Always maintain
exactly one development desktop client connected to exactly one development daemon on this
machine, shared across local worktrees. Check existing process paths and ports before starting
either; reuse the existing pair, or restart it when a rebuild requires it. Leave both running
after development and rebuilds so the user can test the current app. This rule applies to the
interactive development pair; isolated test processes and unrelated production daemons are
separate.

The e2e suite runs `fullyParallel`. A spec that shares mutable state across its cases — a stored
layout, a persisted setting, a restored session — must declare `test.describe.serial`, or it will
pass alone and fail beside its neighbours. Keep new spec files small for the same reason: CI
shards by file, so one 87-case file is one worker no matter how many runners are free.

**`plugins/` is a git submodule** of the private
[AlayaGear/gear-cadre-plugins](https://github.com/AlayaGear/gear-cadre-plugins), and neither a
plain clone nor a new worktree fetches it — `EnterWorktree` and `git worktree add` included. Run
`git submodule update --init plugins` first; until you do, `pnpm install`, the client build and
any `cadred` build stop and print that command. Plugin changes are made in gear-cadre-plugins
(its own PRs and CI, which also publishes them to the registry) and arrive here as a bump of the
pinned commit, which Dependabot proposes weekly. Editing files under `plugins/` in this repository
edits the submodule's working tree, not this repository.

**The dev daemon reads plugins from `plugins/*/dist`, not from source.** Run
`node packages/client/scripts/build-plugin-packages.mjs` after editing anything under `plugins/`
and in every fresh worktree; without it the Store lists the plugin under *Not loaded* and every
service call refuses with "no package on this machine provides `<id>`'s service", which reads like
a routing bug and is not one. The test global setup runs that build for you; set
`CADRE_PLUGIN_PACKAGES=reuse` to skip it when every package is already built (nothing then checks
that what is reused is *current* — but it does check each one is *whole*, a manifest plus every
frame it names, so a `dist/` a concurrent build left half-written is not reused).

The build is **in place** — it empties each `plugins/<dir>/dist/` and writes the frames back into
it — so it holds a per-checkout lock while it runs and a second invocation **waits** rather than
overlapping. Two `pnpm tauri dev` starts, or a dev start beside a `tauri build` or the test suite
(whose global setup runs the same script), used to collide: the second one's wipe deleted the
first one's output mid-write and it died on an `ENOENT` for a file that had been there a moment
before. If a build does report the lock being held, the message names the pid and command holding
it; a lock left by a build that died is reclaimed automatically once that process is gone.

A `dist/` produced that way **is** a plugin package, so `cadre plugin install ./plugins/<dir>/dist`
installs one into the daemon's own tree without packing it first — the fastest way to see a plugin
you are working on go through the same install path a download takes. `cadre plugin pack
./plugins/<dir>/dist` makes the `.tgz` when you want the archive instead.

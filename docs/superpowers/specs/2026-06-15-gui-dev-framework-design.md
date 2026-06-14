# GUI dev framework — design

> Status: Designed · Date: 2026-06-15 · DESIGN.md §4.4 (`@cadre/client`).

## Problem

The desktop GUI is the project's weakest component, and it is the hardest to work on because
**it is only tested in jsdom** — which renders no pixels. There is no way to *see* the GUI
or catch visual/layout regressions, and the Tauri window can't be observed by an automated
agent. We need a framework that lets an agent (Claude) **drive the real app in a real
browser, render any UI state deterministically, capture screenshots it can read, and run
interaction/visual tests** — all headless and scriptable.

## Goals

1. **Viewable by an agent.** Produce PNG artifacts of the GUI in named states that Claude
   reads with the Read tool. This is the "viewing it" half.
2. **Automated testing.** Real-browser interaction + DOM assertions (Playwright), not just
   jsdom unit tests. This is the "testing it" half.
3. **Deterministic state.** Render arbitrary UI states (sessions, transcripts, permission
   prompts, presence, multi-machine, themes…) with no live daemon/relay — seeded synchronously.
4. **Cheap to extend.** Adding a new scenario is a few lines; it automatically gets a
   screenshot + is available for interaction tests.
5. **Self-hostable / CI-safe.** Default gate is DOM/interaction assertions (font-stable);
   pixel-diff visual regression is opt-in (cross-OS font rendering flakes).

Non-goals: replacing the jsdom unit tests (they stay); a hosted Storybook; testing the Rust
Tauri shell (the UI is web tech and runs in plain Chromium — that is exactly what we drive).

## Decision: scenario harness + Playwright (not Storybook)

A lightweight custom harness over Storybook — Storybook is a heavy dep tree and config
surface; the app is already a Vite app with a clean `AppProvider value={{ store, controller }}`
seam, so a second Vite entry that mounts a *seeded* app per URL param is ~100 lines and
reuses the real components. Playwright drives it, screenshots it, and asserts on it.

```
┌── scenarios/ (in @cadre/client) ─────────────────────────┐
│ mock-transport.ts   MockSessionTransport (records sent    │
│                     commands; can emit scripted events).  │
│ seed.ts             helpers to fill a real store          │
│                     (sessions, transcripts, presence, …). │
│ registry.tsx        SCENARIOS: { id, title, description,  │
│                     render(): ReactElement }[]            │
│ main.tsx            reads ?scenario=<id>, mounts it;       │
│                     no param → index list of all scenarios│
└───────────────────────────────────────────────────────────┘
        ▲ served by Vite (scenarios.html entry)
        │
┌── playwright (in @cadre/client) ─────────────────────────┐
│ playwright.config.ts  webServer = vite preview/dev :3100  │
│ e2e/screenshots.spec   for each scenario: goto, wait,     │
│                        screenshot → screenshots/<id>.png  │
│ e2e/scenarios.spec     per-scenario DOM assertions        │
│ e2e/interactions.spec  click Allow / type+send →          │
│                        assert recorded command            │
└───────────────────────────────────────────────────────────┘
```

## Components

### 1. `MockSessionTransport` (`src/scenarios/mock-transport.ts`)

Implements `SessionTransport` (`connect/send/onEvent/close`). Records every sent
`ClientCommandMsg` into an array and exposes an `emit(event: DaemonEventMsg)` to push events
to subscribers. A scenario builds `store + engine(connectWith(mockTransport)) + controller`
exactly like the real app, so the real `controller`/store reducers run. The mock also
publishes a handle on `window.__cadreScenario = { sent, emit }` so Playwright interaction
tests can assert what command a click produced (and inject responses).

### 2. Seed helpers (`src/scenarios/seed.ts`)

Pure functions that drive a real store into a target state through the **real reducers**
(`applyEvent` / setters) so fixtures can't drift from production behavior:
- `seedMachines(store, MachineInfo[])`
- `seedSession(store, SessionSummary)` (+ `setActiveSession`)
- `seedTranscript(store, sessionId, events: {kind,data}[])` → emits `session.event`s
- `seedPresence(store, sessionId, viewers)`, `seedTurn(...)`
- fixture builders for common shapes (a claude session, a transcript with
  assistant_text/tool_call/tool_result, a pending permission_request, a read-only mirror).

### 3. Scenario registry (`src/scenarios/registry.tsx`)

`export const SCENARIOS: Scenario[]` where
`Scenario = { id: string; title: string; description: string; render(): ReactElement }`.
`render()` returns a fully-wired tree — either the full app
(`<AppProvider value={{store,controller}}><App/></AppProvider>`) or a focused component in a
sized container + provider. The id is the URL key and the screenshot filename.

**Initial scenario set** (covers the weak/important surfaces):
- `disconnected` — initial empty state / connection bar.
- `connected-empty` — connected, no sessions.
- `session-transcript` — one claude session, transcript (assistant_text + tool_call +
  tool_result), composer enabled.
- `permission-prompt` — running session with a pending permission_request (Allow/Deny).
- `multi-machine-roster` — sessions across two machines with machine labels + capability chips.
- `relay-picker` — RelayControls open: machines, online dots, capability chips, spawn picker.
- `multi-human-presence` — presence viewers + role badges + turn-lock bar.
- `read-only-mirror` — human-started session: read-only badge, take-over button, disabled composer.
- `share-panel` — owner share panel open.
- `theme-light` / `theme-dark` — `session-transcript` content under two themes (exercise the
  theme system + tokens).

### 4. Scenarios entry (`scenarios.html` + `src/scenarios/main.tsx`)

`scenarios.html` mirrors `index.html` (a `#root` + module script). `main.tsx` reads
`?scenario=<id>` and mounts `SCENARIOS.find(...).render()`; with no param it renders an index
page listing every scenario (id, title, description) as links — useful for manual browsing
via `vite dev`. It applies `BUILTIN_THEMES` and **skips the Tauri theme/fs loaders** (guarded
by `isTauri()`, already false in a browser) so it runs cleanly headless. Add `scenarios.html`
to Vite's `build.rollupOptions.input` so it builds for `vite preview`.

### 5. Playwright (`playwright.config.ts`, `e2e/`)

- `playwright.config.ts`: `testDir: "e2e"`, chromium project, `webServer` runs the scenarios
  app (prefer `vite` dev on a dedicated port e.g. 3100 with `reuseExistingServer`), base URL,
  deterministic viewport (e.g. 1280×800, `deviceScaleFactor: 1`), `screenshot` + `trace`
  on failure.
- `e2e/screenshots.spec.ts`: imports the scenario id list; for each id, `goto
  /scenarios.html?scenario=<id>`, wait for a stable ready signal (a
  `[data-scenario-ready]` attribute the entry sets after mount), `page.screenshot({ path:
  screenshots/<id>.png, fullPage: false })`. These are **artifacts, not diffed** by default.
- `e2e/scenarios.spec.ts`: per-scenario DOM assertions (permission-prompt shows Allow+Deny;
  multi-machine shows both machine names; read-only shows the badge + disabled composer; etc.).
- `e2e/interactions.spec.ts`: real interactions — click **Allow** → assert
  `window.__cadreScenario.sent` contains a `permission.decision {decision:"allow"}`; type a
  message + submit → assert a `session.input`; open the relay picker → assert capability chips.

### 6. Scripts (`packages/client/package.json`)

- `screenshots` — `playwright test e2e/screenshots.spec.ts` (regenerates every PNG).
- `test:e2e` — `playwright test e2e/scenarios.spec.ts e2e/interactions.spec.ts` (the gate).
- `scenarios` — `vite --port 3100` (manual browsing of the index/scenarios).
- `pretest:e2e`/doc note — ensure `playwright install chromium` has been run once.

### 7. Claude-facing workflow doc (`docs/gui-dev-framework.md`)

How an agent operates the framework: list scenarios (read `registry.tsx`), regenerate
screenshots (`pnpm --filter @cadre/client screenshots`), **Read the PNGs in
`packages/client/screenshots/`** to view the GUI, run `test:e2e`, and add a scenario (append
to `SCENARIOS`, re-run). CLAUDE.md gets a one-line pointer. This doc is what makes the
framework an operable capability rather than a pile of files.

## Testing posture

- **Gate (CI-safe):** `scenarios.spec` + `interactions.spec` — DOM/interaction assertions,
  font-stable.
- **Artifacts:** `screenshots.spec` produces PNGs for human/agent viewing; not asserted.
- **Opt-in visual regression:** document `expect(page).toHaveScreenshot()` + `--update-snapshots`
  for same-machine pixel diffing; not in the default gate (cross-OS font flake).
- Existing jsdom unit/e2e tests (`vitest`) are unchanged and still run via `pnpm test`.

## Risks / mitigations

- **Playwright browser download** (Windows): `playwright install chromium` once; the doc + a
  guarded script call it out. If unavailable, the harness + `vite dev` still give manual
  viewing, but automated capture needs the browser — so installation is part of setup.
- **Monaco / dockview heft:** focused component scenarios avoid opening the Monaco editor;
  full-app scenarios rely on dockview (real browser handles it). Mock Monaco in scenarios
  that don't need a real editor to keep shots fast/stable.
- **Determinism:** seed synchronously; no timers/network; fixed timestamps in fixtures; a
  `[data-scenario-ready]` flag gates the screenshot so Playwright never shoots mid-mount.

## Out of scope

Storybook · visual-diff in the default gate · driving the Rust Tauri shell · CI wiring
(the framework is local-first; CI integration is a later, separate step).

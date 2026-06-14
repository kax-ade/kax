# GUI dev framework — implementation plan

> Spec: `docs/superpowers/specs/2026-06-15-gui-dev-framework-design.md`. All paths under
> `packages/client/`. TS-first pnpm monorepo. Conventional Commits; no AI co-author trailers.
> Verify with `pnpm --filter @cadre/client build`, `pnpm --filter @cadre/client test`
> (vitest, unchanged), and the new Playwright scripts.

## Task 1 — `MockSessionTransport`

`src/scenarios/mock-transport.ts`: a class implementing `SessionTransport` from
`@cadre/transport/client`:
- `connect()` resolves; `close()` resolves.
- `send(cmd)` pushes `cmd` into a public `sent: ClientCommandMsg[]`.
- `onEvent(h)` registers; `emit(event: DaemonEventMsg)` calls all handlers (so scenarios push
  events through the real store reducers).
- Expose a `{ sent, emit }` handle; the scenario entry assigns it to
  `(window as any).__cadreScenario` for Playwright.

## Task 2 — seed helpers

`src/scenarios/seed.ts`: functions operating on a real `StoreApi<SessionState>` via its
public actions/`applyEvent` (NOT by hand-mutating internals):
- `seedMachines(store, MachineInfo[])`, `seedSession(store, SessionSummary, { active? })`,
  `seedTranscript(store, sessionId, Array<{kind,data}>)` (emits `session.event`s with
  incrementing seq + fixed ts), `seedPresence(store, sessionId, PresenceViewer[])`,
  `seedTurn(store, sessionId, holder, expiresAt)`.
- Fixture builders: `claudeSession(id, cwd)`, `transcriptSample()`,
  `permissionRequestEvent(requestId, tool)`, `mirrorSession(id)`, `machine(id, name, online,
  capabilities)`.
Use `@cadre/protocol` types; keep timestamps fixed for determinism.

## Task 3 — scenario registry

`src/scenarios/registry.tsx`: `export interface Scenario { id; title; description;
render(): ReactElement }` and `export const SCENARIOS: Scenario[]`. Each scenario builds a
fresh `createSessionStore()`, seeds it, builds an engine wired to a `MockSessionTransport`
(`engine.connectWith(mock)` is fine; or construct a controller with a mock engine), a real
`createController(store, engine)`, sets `BUILTIN_THEMES` + a chosen theme via
`store.getState().setThemeId/setThemeMode`, and returns the tree. Provide a small
`renderApp(store, controller)` helper (wraps `<AppProvider>` + `<App/>`) and a
`renderComponent(store, controller, node)` helper (provider + sized container) so scenarios
choose full-app vs focused.

Implement the 11 scenarios from spec §3: `disconnected`, `connected-empty`,
`session-transcript`, `permission-prompt`, `multi-machine-roster`, `relay-picker`,
`multi-human-presence`, `read-only-mirror`, `share-panel`, `theme-light`, `theme-dark`.
For scenarios that would open the Monaco editor in the dock, mock or avoid it (a focused
`SessionPanel` render is acceptable where the full dock is noisy). Seed `relayUser` (via
`store.getState().setRelayUser`) for `relay-picker`/`share-panel` so RelayControls shows the
machine list; you may render `<RelayControls/>` focused (open state) if driving the dropdown
in full-app is awkward — but prefer full-app where it renders cleanly.

Export `export const SCENARIO_IDS = SCENARIOS.map(s => s.id)` for the Playwright specs.

## Task 4 — scenarios entry + Vite

- `scenarios.html` at package root (mirror `index.html`, script → `/src/scenarios/main.tsx`).
- `src/scenarios/main.tsx`: parse `?scenario=`; if matched, `createRoot(...).render(scenario.render())`,
  then set `document.documentElement.setAttribute("data-scenario-ready","true")` after a
  microtask/`requestAnimationFrame` so Playwright can await it; if no/unknown param, render an
  index list (links to `?scenario=<id>` with title + description). Import `./styles.css` +
  `../fonts.js`. Do NOT call the Tauri theme/fs loaders (browser; `isTauri()` is false).
- `vite.config.ts`: add `build.rollupOptions.input` with both `index.html` and
  `scenarios.html` (use `resolve(__dirname, ...)`). Keep dev server working for both.

## Task 5 — Playwright

- Add devDeps: `@playwright/test`. `playwright.config.ts`: `testDir: "e2e"`, one chromium
  project, `use: { baseURL: "http://localhost:3100", viewport: { width: 1280, height: 800 },
  deviceScaleFactor: 1 }`, `webServer: { command: "pnpm exec vite --port 3100 --strictPort",
  url: "http://localhost:3100/scenarios.html", reuseExistingServer: !process.env.CI,
  timeout: 120_000 }`, screenshots/trace on failure.
- `e2e/_ready.ts` helper: `gotoScenario(page, id)` → `page.goto("/scenarios.html?scenario="+id)`
  then `await page.waitForSelector("html[data-scenario-ready=true]")`.
- `e2e/screenshots.spec.ts`: `for (const id of SCENARIO_IDS)` → gotoScenario, screenshot to
  `screenshots/${id}.png`. (Import `SCENARIO_IDS` from `../src/scenarios/registry`.)
- `e2e/scenarios.spec.ts`: per-scenario DOM assertions (at least: permission-prompt →
  Allow+Deny visible; multi-machine-roster → both machine names; read-only-mirror → read-only
  badge + take-over button; relay-picker → a capability chip; multi-human-presence → a viewer
  badge).
- `e2e/interactions.spec.ts`: permission-prompt → click Allow → assert
  `await page.evaluate(() => (window as any).__cadreScenario.sent)` contains a
  `permission.decision` with `decision:"allow"`; session-transcript → fill the composer +
  submit → assert a `session.input` with the text.

## Task 6 — scripts + gitignore

`package.json` scripts: `"screenshots": "playwright test e2e/screenshots.spec.ts"`,
`"test:e2e": "playwright test e2e/scenarios.spec.ts e2e/interactions.spec.ts"`,
`"scenarios": "vite --port 3100 --strictPort"`. Add `screenshots/` and `playwright-report/`
and `test-results/` to `packages/client/.gitignore` (create it) — screenshots are artifacts,
not committed. Run `pnpm exec playwright install chromium` so the browser is present.

## Task 7 — verify (Codex)

Run, and report results:
- `pnpm --filter @cadre/client build` (tsc -b must still pass with the new entry; ensure
  scenarios files are included in the tsconfig or excluded from `build` appropriately —
  Playwright `e2e/` must not break `tsc -b`; if needed give Playwright its own tsconfig or
  exclude `e2e` from the app build).
- `pnpm --filter @cadre/client test` (existing vitest suite still green).
- `pnpm --filter @cadre/client screenshots` → confirm a PNG exists for every scenario id in
  `packages/client/screenshots/`.
- `pnpm --filter @cadre/client test:e2e` → all interaction/DOM specs green.

## Report format
Files changed/added; the exact commands to (a) regenerate screenshots and (b) run the e2e
gate; the list of generated screenshot paths; any deviation + rationale; confirmation that
build, vitest, screenshots, and test:e2e all succeed (with the Playwright browser installed).

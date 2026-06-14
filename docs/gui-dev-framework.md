# GUI dev framework — how to view and test the desktop client

The desktop GUI (`@cadre/client`) renders in a Tauri webview that an automated agent can't
observe, and the unit tests run in jsdom (no pixels). This framework lets you **render the
real app in arbitrary, deterministic states, capture screenshots you can read, and run
interaction/DOM tests headlessly** — without a live daemon or relay.

Design + rationale: `docs/superpowers/specs/2026-06-15-gui-dev-framework-design.md`.

## The two things you can do

### 1. View the GUI (screenshots you can Read)

```bash
pnpm --filter @cadre/client screenshots
```

This launches headless Chromium against the scenarios app and writes one PNG per scenario to
`packages/client/screenshots/<id>.png`. **Read those PNGs with the Read tool** to actually
see the rendered UI. Screenshots are gitignored artifacts — regenerate them anytime.

### 2. Test the GUI (the gate)

```bash
pnpm --filter @cadre/client test:e2e
```

Runs the Playwright DOM-assertion + interaction specs (`e2e/scenarios.spec.ts`,
`e2e/interactions.spec.ts`) in real Chromium: e.g. clicking **Allow** records a
`permission.decision`, submitting the composer records a `session.input`, the multi-machine
roster shows both machines, etc. This is the deterministic, font-stable gate.

The existing jsdom unit tests are unchanged and still run via `pnpm --filter @cadre/client test`.

## One-time setup

Playwright needs a browser binary:

```bash
pnpm --filter @cadre/client exec playwright install chromium
```

## Browse interactively (optional, for a human)

```bash
pnpm --filter @cadre/client scenarios   # vite dev on http://localhost:3100
```

Open `http://localhost:3100/scenarios.html` for an index of every scenario, or
`?scenario=<id>` to jump to one.

## Scenarios

Each scenario seeds a real store + controller (via `src/scenarios/seed.ts` and a
`MockSessionTransport` that records sent commands on `window.__cadreScenario`) and renders the
real components. They live in `packages/client/src/scenarios/registry.tsx`. Current set:

`disconnected` · `connected-empty` · `session-transcript` · `permission-prompt` ·
`multi-machine-roster` · `relay-picker` · `multi-human-presence` · `read-only-mirror` ·
`share-panel` · `theme-light` · `theme-dark`.

## Add a scenario

Append an entry to `SCENARIOS` in `src/scenarios/registry.tsx`:

```tsx
{
  id: "my-state",
  title: "My state",
  description: "what this shows",
  render() {
    const { store, controller } = makeScenario();   // fresh seeded store + mock-backed controller
    seedSession(store, claudeSession("s-1", "C:/work/x"), { active: true });
    seedTranscript(store, "s-1", [{ kind: "assistant_text", data: { text: "hi" } }]);
    return renderApp(store, controller);             // or renderComponent(store, controller, <X/>)
  },
}
```

It is automatically picked up by `screenshots` (a new PNG) and available at
`?scenario=my-state`. Add a DOM/interaction assertion to `e2e/scenarios.spec.ts` /
`e2e/interactions.spec.ts` if it should be gated. Seed only through the store's real actions
(`applyEvent`/setters) so fixtures can't drift from production behavior.

## Notes

- Deterministic: scenarios seed synchronously with fixed timestamps; the entry sets
  `html[data-scenario-ready=true]` after mount and Playwright waits on it, so shots are never
  captured mid-render.
- Visual regression (pixel diffing) is intentionally **not** in the default gate (cross-OS
  font rendering flakes). For same-machine pixel diffs use Playwright's
  `expect(page).toHaveScreenshot()` with `--update-snapshots`.

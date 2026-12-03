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

**A new spec in `e2e/` joins the gate by existing.** `test:e2e` is a bare `playwright test`, so
the suite is the directory; the only exclusions are the two `testIgnore` names in
`playwright.config.ts`, each with its reason there. That is deliberate and recent: the script
used to enumerate its files, and three written, committed specs sat in no list and ran in no
workflow for months (issue #227). If a spec must stay out, add it to `testIgnore` and say why —
so skipping is the thing a diff shows, rather than the thing that happens by default.

The existing jsdom unit tests are unchanged and still run via `pnpm --filter @cadre/client test`.

### 3. Test the *packaged* app (Windows only, needs an installer)

```bash
pnpm --filter @cadre/client test:packaged
```

Everything above runs the bundle in Chromium behind an HTTP server, which cannot see the
packaging layer at all: assets embedded in the executable and served over `tauri://`, the
Content-Security-Policy arriving as a response header with Tauri's own nonces, and the `cadre`
engine living beside the app as a bundled sidecar. Those break independently, and have — the
first run of this spec found that the installed app could not execute its engine at all (the Node
engine it had then has since been replaced by the Rust sidecar).

It needs an installed artifact, so it is **not** part of `test:e2e`:

```bash
pnpm --filter @cadre/client tauri build
"packages/client/src-tauri/target/release/bundle/nsis/Gear Cadre_<version>_x64-setup.exe" /S
pnpm --filter @cadre/client test:packaged
```

It launches the installed app with WebView2 remote debugging on, attaches Playwright over
CDP, and points the window at a stub daemon (in an isolated `CADRE_CONFIG_DIR` and
`WEBVIEW2_USER_DATA_FOLDER`, so it touches neither your `~/.cadre` nor your app profile).
`CADRE_PACKAGED_APP` overrides where it looks for the exe.

**Run it locally; CI cannot.** `.github/workflows/installer.yml` builds, installs and
verifies the packaged engine on pushes to `main`, but it does not drive the window: the
hosted runner's WebView2 drops `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`, so the debugging
endpoint never opens there. Measured, including ruling out a runtime-version difference —
the reasoning is in the workflow comment. macOS and Linux have no equivalent at all; their
webviews expose no CDP endpoint.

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
- Every spec imports `test`/`expect` from `e2e/_fixtures.ts`, not from `@playwright/test`.
  That is where the browser-crash reporter lives: when a renderer dies, Playwright says only
  `Page crashed`, so the fixture subscribes to Chromium's `Target.targetCrashed` and reports
  the **process exit code** plus a two-minute history of the machine's free memory. Both land
  on stderr and in a `browser-crashes` attachment under `test-results/`, which CI uploads.
  `e2e/crash-report.spec.ts` keeps the reporter honest by killing a renderer on purpose. See
  issue #66 for the flake it exists to make legible.

## Plugin frames

Build the packages before testing a plugin in a checkout. The builder creates each contribution's
self-contained HTML under `plugins/<dir>/dist/frame/`. The host passes that HTML to the sandboxed
frame loader, which runs its module scripts through `blob:` imports. The desktop CSP hashes the
loader's script. See [the package build steps](../CONTRIBUTING.md#rebuild-plugin-packages-for-the-dev-daemon)
and [the loader CSP test](../packages/client/e2e/csp.spec.ts).

When upgrading an upstream client used by Asset Studio or UI Studio, check its dialogs. Plugin
frames omit `allow-modals` and `allow-forms`, so the adapters use in-frame dialogs and explicit button
handlers. The build counts the upstream `prompt` and `confirm` sites it rewrites, and an unexpected
count means the new release needs review. See [the upstream patch table](../packages/client/scripts/plugin-frame-upstream.mjs).

Asset Studio stages uploads in `.cadre/asset-studio/.import-tmp/` inside the workspace. The client
creates the staging directory before its first write. Test an upload with a fresh workspace when
changing this code. The daemon-backed [Asset Studio test](../packages/client/e2e/plugin-real-daemon.spec.ts)
and [UI Studio test](../packages/client/e2e/plugin-ui-studio-real-daemon.spec.ts) exercise the
service as well as the frame.

The original package and loader decisions are recorded in the
[September 2026 plugin packages design](superpowers/specs/2026-09-08-plugin-packages-design.md).

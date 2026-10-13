# Mirasim open-box setup: package inspection

Date: 2026-10-08. Reference: `~/Downloads/Mirasim-0.0.426-arm64.dmg`.
Purpose: inform CADRE's full-app setup tutorial. This is inspection of the shipped
JavaScript, not an upstream source checkout or a live walkthrough.

## Extraction

Mounted the DMG read-only and extracted its Electron archive with `@electron/asar`:

```sh
hdiutil attach -readonly -nobrowse ~/Downloads/Mirasim-0.0.426-arm64.dmg
npx --yes @electron/asar extract \
  '/Volumes/Mirasim 0.0.426-arm64/Mirasim.app/Contents/Resources/app.asar' \
  /tmp/cadre-mirasim-0.0.426-reference
```

The relevant desktop renderer is
`/tmp/cadre-mirasim-0.0.426-reference/dist/renderer/assets/index-BxBqL12t.js`.
The sibling `settings-modal-CnM3ohk6.js` contains Settings. Both were formatted
with Prettier for inspection. Names below are generated bundle symbols; line
numbers refer to these formatted local files, not Mirasim's original sources.
Extracted third-party code stays outside the CADRE repository.

The package also has `Contents/Resources/web/app/assets/`. Its
`plans-panel-DME2k9fu.js` exposes onboarding copy, but the desktop archive is
the reference for the actual full-app component.

## Observed implementation

| Artifact | Location in formatted desktop bundle | Evidence |
| --- | --- | --- |
| Full-window shell | `vC`, line 152243 | `fixed inset-0 z-[200]`, opaque app surface, `role="dialog"`, `aria-modal="true"`. |
| Step indicator | `XWe`, line 152136 | Ordered labels with `aria-current="step"`, chevrons, checks on earlier steps. Labels are informational rather than navigation buttons. |
| Layout | `vC` | Native drag region; progress header and language selector; scrolling main; persistent footer. Main uses a 1060px maximum width, a 480px task column, and an aside hidden below `lg`. |
| Page controller | `Cqe`, line 154538 | Three pages: `signin`, `agents`, `extensions`; explicit Back/Continue/Get started transitions. |
| Readiness | `Cqe` | Loading blocks Continue; sign-in is required; agent installation can continue in the background; final page checks installation readiness again. Missing agent authentication is a warning. |
| Existing tools | `wqe`, line 154066 | Detects installations, reports status, offers install/update/reinstall and vendor sign-in; SSH-only is an alternative. |
| First-run tracking | `FUe`, line 157545; `Aqe`, line 154708 | Reads daemon `onboardedVersion`; empty means setup; completion sends `setOnboardingSeen`. Automatic flow is local and waits for readiness. |
| Repeatable tutorial | `vBe`, line 133849; command registration near 134070 | `tour.start` restarts a separate walkthrough anchored to existing app elements. |

Representative recovered expressions:

```js
// vC: the entire app is the setup surface.
className: "fixed inset-0 z-[200] flex flex-col bg-[var(--surface-0)]"

// Cqe: one page is rendered at a time.
const xy = ["signin", "agents", "extensions"];
// Continue: signin -> agents -> extensions -> commit choices + onDone().

// FUe: completion records a version through the daemon.
t.post({ type: "setOnboardingSeen", version: a.version });
```

## What CADRE should take from it

1. Setup owns the whole app window, outside workspace/editor routing.
2. Each page has a single task, a visible current step, and a consistent footer.
3. Loading, working, missing, and failed states belong beside the task being configured.
4. Existing installations are recognized; setup does not make users repeat completed work.
5. First-run presentation has its own remembered state, separate from machine readiness.
6. Language selection is available before setup finishes.

Use CADRE's existing typography, palette, buttons, provider controls and project rules.
Mirasim's mandatory platform account, pricing sidebar, agent installers, SSH workflow,
and skill-directory migration are different product/backend capabilities.

The inspected Settings bundle does not expose a restart of the full onboarding
flow. The repeatable `tour.start` is a separate UI tour. **Settings > Quick setups
that reopens the actual setup flow is CADRE's requested addition**, not an observed
Mirasim behavior.

## Limits

No Mirasim account was created, no installation action was run, and no live pixels
were checked. Code establishes the layout and transitions; it does not establish
that every shipped Mirasim action succeeds. The `aria-modal` attribute alone also
does not establish a focus trap or prevent background shortcuts. CADRE should use
its existing Radix dialog infrastructure and test those behaviors explicitly.

CADRE proposal: [full-app quick setup plan](../plans/2026-10-08-full-app-quick-setup.md).

# shadcn/ui Adoption (Broad Restyle) — Design

**Date:** 2026-06-24
**Component:** `desktop` (`@cadre/client`)
**Status:** Approved (brainstorm) — ready for implementation plan

## 1. Goal

Adopt **shadcn/ui** as the desktop client's component layer and restyle the app's
interactive surfaces onto it: vendor shadcn primitives into `src/components/ui/`, then
migrate dialogs, menus, and form controls across Settings, the top bar, the sidebar,
and the relay/share/spawn surfaces. Behaviour and look stay the same (tokens are
unchanged); the gains are accessibility (focus-trap, keyboard nav, dismiss layers),
animations, and one consistent component vocabulary. The one intentional UX change is a
`⋯` overflow menu for worktree row actions (the `DropdownMenu` consumer).

## 2. Why this is low-risk (current state)

The client was already built to shadcn's contract:

- **Token names match exactly.** `src/theme/resolve.ts` emits `--background`,
  `--foreground`, `--card[-foreground]`, `--popover[-foreground]`, `--primary[-foreground]`,
  `--secondary[-foreground]`, `--muted[-foreground]`, `--accent[-foreground]`,
  `--destructive[-foreground]`, `--border`, `--input`, `--ring`, `--radius`, and
  `src/styles.css` seeds the same for `:root`/`.dark`. `tailwind.config.js` maps every one
  of these to Tailwind color/border-radius utilities (incl. `rounded-sm/md/lg` via
  `--radius-sm/md/lg`). shadcn components use these exact utility classes, so they inherit
  the runtime themes/fonts with **no visual reconciliation**.
- **Plumbing present.** `tsconfig.json` has `moduleResolution: "Bundler"`, `baseUrl: "."`,
  and `paths: { "@/*": ["src/*"] }`; `vite.config` has the matching `@` alias; `cn()` lives
  at `src/lib/utils.ts` (`@/lib/utils`); `darkMode: ["class"]`.

What's missing for shadcn: the `tailwindcss-animate` plugin, a `components.json`, the
vendored component files, and a few npm deps. Plus a test-harness adjustment (Radix in
jsdom — see §4).

## 3. Foundation setup

- **Deps (runtime):** `class-variance-authority`, `tailwindcss-animate`, `lucide-react`,
  and the per-component Radix packages the CLI installs (`@radix-ui/react-dialog`,
  `@radix-ui/react-dropdown-menu`, `@radix-ui/react-select`, `@radix-ui/react-switch`,
  `@radix-ui/react-label`, `@radix-ui/react-popover`, `@radix-ui/react-slot`). `clsx` +
  `tailwind-merge` already present.
- **Deps (dev):** `@testing-library/user-event` (to drive Radix controls in unit tests).
- **Tailwind:** add `require("tailwindcss-animate")` to `plugins` in `tailwind.config.js`.
  Leave the existing `theme.extend` untouched.
- **`components.json`** (hand-written; do **not** run `shadcn init`, which would try to
  rewrite `styles.css`/`tailwind.config.js`):
  ```json
  {
    "$schema": "https://ui.shadcn.com/schema.json",
    "style": "new-york",
    "rsc": false,
    "tsx": true,
    "tailwind": {
      "config": "tailwind.config.js",
      "css": "src/styles.css",
      "baseColor": "neutral",
      "cssVariables": true,
      "prefix": ""
    },
    "aliases": { "components": "@/components", "ui": "@/components/ui", "utils": "@/lib/utils", "hooks": "@/hooks", "lib": "@/lib" },
    "iconLibrary": "lucide"
  }
  ```
- **Vendor primitives** with `npx shadcn@latest add <name>` (the **`add`** subcommand only,
  which just writes files into `src/components/ui/` and installs Radix deps). Vendor exactly:
  `button`, `dialog`, `dropdown-menu`, `select`, `switch`, `label`, `input`, `popover`.
  (No `separator`/`tooltip`/`toggle-group` — YAGNI for this scope.)
- **`verbatimModuleSyntax` fix-up:** the repo sets `verbatimModuleSyntax: true`. After
  vendoring, convert any value-position type imports in `ui/*` to `import { type X }` /
  `import type` (commonly `VariantProps` from `class-variance-authority`). Run
  `npx tsc --noEmit` and fix until clean.
- **Foundation acceptance:** `npx tsc --noEmit`, `npx vitest run`, and
  `pnpm --filter @cadre/client test:e2e` all pass with **no app file changed yet** (only
  `ui/` added, config + deps). This proves the base before any migration.

## 4. Testing strategy for Radix components (cross-cutting)

Radix primitives need browser APIs jsdom lacks, and several existing unit tests drive
native `<select>`/checkbox via `fireEvent.change`, which won't work once those become
Radix `Select`/`Switch`. Strategy:

1. **jsdom polyfills** in `vitest.setup.ts` (added once, Phase A): no-op
   `Element.prototype.hasPointerCapture` / `releasePointerCapture` / `scrollIntoView`, and a
   minimal `ResizeObserver`. These let Radix `Select`/`DropdownMenu`/`Dialog` mount and open
   under jsdom.
2. **Interaction-based tests.** Where a test currently does
   `fireEvent.change(getByLabelText("x"), { target: { value } })` on a native select, rewrite
   it with `@testing-library/user-event`: click the `Select` trigger, then click the option
   by name; assert the store update as before. The trigger keeps the same `aria-label` so the
   query is unchanged.
3. **Preserve `aria-label`s and accessible names** on every migrated control
   (`"theme"`, `"display font"`, `"share with user"`, `"share role"`, `"vendor"`,
   `"permissions"`, `"run in"`, `"active workspace"`, `"new workspace"`, `"open settings"`,
   `"daemon url"`, `"display name"`, `relay-only`, `"close share"`, `"close flow"`,
   `"close settings"`, the `Connect`/`Disconnect`/`Share`/`Spawn` button text). Existing
   unit + e2e locators must keep matching. Where a native `<select>` had no `aria-label` but
   an associated `<label htmlFor>` (ShareDialog/SpawnFlow), give the shadcn `Select` trigger
   an equivalent `aria-label` so `getByLabelText` still resolves.
4. **e2e is the behavioral net.** Playwright drives real Chromium, where Radix works without
   polyfills. The existing scenarios (`settings-*`, `share-panel`, `relay-picker`,
   `multi-machine-roster`, `read-only-mirror`) and `interactions.spec.ts` cover the migrated
   surfaces; extend interactions where a behaviour (e.g. overflow menu → Merge) needs a guard.
5. **Screenshots each phase** (`pnpm --filter @cadre/client screenshots`) to confirm zero
   visual drift against the prior PNGs.

## 5. Phases

Each phase is a self-contained commit series. After each: `tsc --noEmit`, `vitest run`,
`test:e2e`, and screenshot review must be green before the next.

### Phase A — Foundation
Everything in §3 + §4.1 polyfills. New files under `src/components/ui/`, edits to
`tailwind.config.js`, `vitest.setup.ts`, `package.json`, new `components.json`. No
behaviour change.

### Phase B — Settings surface
- `Modal.tsx`: keep the public API `{ open, title, onClose, children }` but reimplement its
  body with shadcn `Dialog` (`<Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>`
  + `DialogContent` with an accessible title from `title`, rendered visually-hidden if the
  content provides its own header). Portal/overlay/`Esc`/focus-trap now come from Radix.
  Update `Modal.test.tsx`: keep the "renders nothing when closed", "labelled dialog",
  and "Escape closes" assertions; replace the hand-rolled backdrop-vs-card click tests with
  Radix-appropriate ones (overlay click closes via `onOpenChange`).
- `SettingsModal.tsx`: unchanged structurally (still hosts the rail + sections inside
  `Modal`); the close `×` may use a shadcn `Button variant="ghost" size="icon"` but keeps
  `aria-label="close settings"`.
- `settings/AppearanceSettings.tsx`: theme + 3 font `<select>` → shadcn `Select`; mode
  segmented buttons → shadcn `Button` (variant `default` when active, `outline` otherwise);
  Export → `Button variant="outline"`. Rewrite `AppearanceSettings.test.tsx` per §4.2 for the
  Selects; the mode-button assertions stay (still `getByRole("button", { name: "dark" })`).
- `settings/ConnectionSettings.tsx`: `<input>` → shadcn `Input` (+ `Label`); relay-only
  checkbox → shadcn `Switch` (+ `Label`, keep accessible name matching `/relay-only/i`).
  Update `ConnectionSettings.test.tsx` (Input change still works via `fireEvent`/userEvent;
  Switch via click).
- `settings/KeybindingsSettings.tsx`: rebind buttons + Reset → shadcn `Button`. Capture
  logic unchanged. Test largely unchanged (still `Button` with `aria-label`).
- `settings/AboutSettings.tsx`: no controls; leave as-is.

### Phase C — Top bar + sidebar
- `ConnectionBar.tsx`: Connect/Disconnect → shadcn `Button` (Connect `variant="default"`,
  Disconnect `variant="outline"`). Status dot/url/transport unchanged.
- `WorkspaceSidebar.tsx`: workspace `<select>` → shadcn `Select` (keep
  `aria-label="active workspace"`); `+` new-workspace, `Add project...`, and `⚙ Settings`
  footer → shadcn `Button` (ghost/outline) keeping their `aria-label`s; `AddProjectRow`
  machine `<select>` → `Select`. Update `WorkspaceSidebar.test.tsx` for Select interactions.

### Phase D — Dialogs & menus
- `ShareDialog.tsx`: wrap in shadcn `Dialog` (it currently renders as a bare panel placed by
  its parent); role `<select>` → `Select` (keep `aria-label="share role"`), input → `Input`,
  Share → `Button`. The parent (`WorkspaceSidebar` `ProjectBlock`) currently mounts it
  conditionally; switch to controlled `Dialog open` driven by the same `shareOpen` state.
  Update `ShareDialog.test.tsx` for the Select.
- `SpawnFlow.tsx`: same treatment — `Dialog`, three `Select`s (`vendor`, `permissions`,
  `run in`), Spawn `Button`. Driven by existing `flowOpen` state.
- `RelayControls.tsx`: the "Relay" button + absolute panel → shadcn `Popover`
  (`PopoverTrigger` = the Relay button, `PopoverContent` = the existing roster/enroll body);
  relay-only checkbox → `Switch`; inner buttons → `Button`. Keep `fetchImpl` seam and all
  existing text/labels so `RelayControls.test.tsx` + the `relay-picker`/`multi-machine-roster`
  scenarios still pass (the scenario opens it by clicking the trigger — still a button).
- **Worktree overflow menu (the `DropdownMenu`):** in `WorkspaceSidebar`'s worktree row,
  replace the inline hover `Merge`/`Discard` buttons with a single `⋯` trigger
  (`aria-label="worktree actions"`) opening a shadcn `DropdownMenu` with `Merge` and
  `Discard` items (gated by the same `capabilities.merge` / `!isPrimary` conditions, calling
  the same `controller.mergeWorktree` / `removeWorktree`). Add an `interactions.spec.ts` e2e:
  open the menu, click `Merge`, assert the sent frame. Keep per-item `aria-label`s
  (`merge <ref>` / `discard <ref>`) so any existing query still resolves.

## 6. Non-goals

- No change to the theme system, theme JSON schema, or token values.
- No `shadcn init` (only `add`); no rewrite of `styles.css` or `tailwind.config.theme`.
- No wholesale icon migration to lucide (shadcn components bring their own internal icons;
  app's existing `●`/`⚙`/text affordances stay except where a control becomes a shadcn one).
- No protocol/daemon changes.
- Monaco and dockview untouched.

## 7. Risks & mitigations

- **Radix-in-jsdom test breakage** → §4 (polyfills + user-event + interaction rewrites; lean
  on e2e). This is the largest cost and is concentrated in the `*.test.tsx` rewrites for
  components that gain `Select`/`Switch`.
- **`verbatimModuleSyntax`** → §3 fix-up step (type-only imports in vendored files).
- **Animations no-op** if `tailwindcss-animate` isn't wired → §3 plugin step; screenshot
  review per phase.
- **Accessible-name drift breaking e2e/unit locators** → §4.3 preserve every `aria-label`.
- **`Select` value typing**: shadcn `Select` `onValueChange` returns `string`; cast back to
  the union types (`ShareRole`, `Vendor`, `PermissionMode`, `ThemeMode`, font names) exactly
  as the native `onChange` did.

## 8. Files

**New:** `packages/client/components.json`; `packages/client/src/components/ui/{button,dialog,dropdown-menu,select,switch,label,input,popover}.tsx` (vendored).
**Modified (config/test base):** `tailwind.config.js`, `package.json`, `vitest.setup.ts`.
**Modified (Phase B):** `components/Modal.tsx`, `components/SettingsModal.tsx`, `components/settings/{AppearanceSettings,ConnectionSettings,KeybindingsSettings}.tsx` + their tests, `components/Modal.test.tsx`.
**Modified (Phase C):** `components/ConnectionBar.tsx`, `components/WorkspaceSidebar.tsx` (+ test).
**Modified (Phase D):** `components/ShareDialog.tsx` (+ test), `components/SpawnFlow.tsx` (+ any test), `components/RelayControls.tsx`, `components/WorkspaceSidebar.tsx` (overflow menu), `e2e/interactions.spec.ts`.

## 9. Open questions

None. Decisions captured: broad restyle across all four phases; keep the `⋯` overflow menu;
spec + implement all phases in one cycle ("auto mode"); style `new-york`, base color
`neutral`, icons `lucide`.

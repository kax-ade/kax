# shadcn/ui Adoption (Broad Restyle) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Adopt shadcn/ui as the desktop client's component layer and migrate Settings, the top bar, the sidebar, and the relay/share/spawn surfaces onto vendored shadcn primitives, plus a `⋯` worktree overflow menu.

**Architecture:** Vendor shadcn primitives into `src/components/ui/` (consumed via the already-configured `@/` alias). The theme tokens already match shadcn's contract, so components inherit runtime themes with no visual change. Migrate behaviour-bearing controls (dialogs, selects, switches, buttons, one dropdown menu) while preserving every `aria-label`/accessible name so existing unit + e2e locators keep matching. Radix needs jsdom polyfills + interaction-based unit tests.

**Tech Stack:** React 18, TypeScript (`moduleResolution: Bundler`, `verbatimModuleSyntax: true`), Tailwind 3, shadcn/ui (new-york) over Radix, Zustand, Vitest + @testing-library/react + user-event (jsdom), Playwright e2e.

Spec: `docs/superpowers/specs/2026-06-24-shadcn-ui-adoption-design.md`

**Conventions:** Run unit tests from `cd packages/client` (`npx vitest run <path>`). Commit per task with Conventional Commits, scope `desktop`, no AI co-author. Do not push. After each **phase**, run `npx tsc --noEmit && npx vitest run` and `pnpm --filter @cadre/client test:e2e` and re-capture screenshots.

**Test harness reminder:** `render(<AppProvider value={{ store, controller }}>{node}</AppProvider>)` with `createSessionStore()`; `const noop = () => ({}) as unknown as Controller`. Radix `Select`/`Switch` interactions use `userEvent` (see Task A2 for the polyfills that make this work in jsdom).

---

# PHASE A — Foundation

## Task A1: Deps, components.json, Tailwind animate plugin

**Files:**
- Modify: `packages/client/package.json`
- Create: `packages/client/components.json`
- Modify: `packages/client/tailwind.config.js`

- [ ] **Step 1: Install runtime + dev deps**

Run (from repo root):
```bash
pnpm --filter @cadre/client add class-variance-authority tailwindcss-animate lucide-react
pnpm --filter @cadre/client add -D @testing-library/user-event
```
Expected: `package.json` gains these deps; lockfile updates.

- [ ] **Step 2: Create `components.json`**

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
  "aliases": {
    "components": "@/components",
    "ui": "@/components/ui",
    "utils": "@/lib/utils",
    "hooks": "@/hooks",
    "lib": "@/lib"
  },
  "iconLibrary": "lucide"
}
```

- [ ] **Step 3: Add the animate plugin to Tailwind**

In `packages/client/tailwind.config.js`, change the last line `plugins: [],` to:
```js
  plugins: [require("tailwindcss-animate")],
```
Leave `theme.extend` and everything else unchanged.

- [ ] **Step 4: Verify the app still builds/tests (no components yet)**

Run: `cd packages/client && npx tsc --noEmit && npx vitest run`
Expected: PASS (188 tests). No behaviour change.

- [ ] **Step 5: Commit**

```bash
git add packages/client/package.json packages/client/pnpm-lock.yaml ../../pnpm-lock.yaml packages/client/components.json packages/client/tailwind.config.js
git commit -m "build(desktop): add shadcn deps, components.json, tailwindcss-animate"
```
(If the lockfile lives only at repo root, adjust the `git add` to the path that actually changed.)

---

## Task A2: Vendor primitives + jsdom polyfills + verbatimModuleSyntax fixups

**Files:**
- Create: `packages/client/src/components/ui/{button,dialog,dropdown-menu,select,switch,label,input,popover}.tsx`
- Modify: `packages/client/vitest.setup.ts`

- [ ] **Step 1: Vendor the primitives via the CLI (non-interactive)**

Run (from `packages/client`):
```bash
npx shadcn@latest add button dialog dropdown-menu select switch label input popover --yes --overwrite
```
Expected: files created under `src/components/ui/`; any missing Radix deps installed. If the CLI reports it cannot find `components.json`, confirm you are in `packages/client` (Task A1 created it there).

- [ ] **Step 2: Fix `verbatimModuleSyntax` type-import violations**

Run: `cd packages/client && npx tsc --noEmit`
For each error of the form "'X' is a type and must be imported using a type-only import" in `src/components/ui/*`, change that import to a type-only form. The common one is in files using `class-variance-authority`:
```ts
// before
import { cva, VariantProps } from "class-variance-authority";
// after
import { cva, type VariantProps } from "class-variance-authority";
```
Repeat until `npx tsc --noEmit` is clean.

- [ ] **Step 3: Ensure `DialogContent` can suppress its built-in close button**

Open `src/components/ui/dialog.tsx`. If `DialogContent` already accepts a `showCloseButton` prop, do nothing. Otherwise add it so wrapped dialogs can keep their own close control. Make the close render conditional:
```tsx
function DialogContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & { showCloseButton?: boolean }) {
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content className={cn(/* ...existing classes... */)} {...props}>
        {children}
        {showCloseButton ? (
          /* ...the existing close <DialogPrimitive.Close> block, unchanged... */
        ) : null}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}
```
Keep the existing class names and close-button markup exactly; only gate it behind `showCloseButton`.

- [ ] **Step 4: Add jsdom polyfills so Radix mounts in unit tests**

Append to `packages/client/vitest.setup.ts`:
```ts
// Radix primitives (Select, DropdownMenu, Dialog) rely on browser APIs jsdom lacks.
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
if (typeof Element !== "undefined") {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
}
```

- [ ] **Step 5: Smoke-test a Radix Select under jsdom**

Create a temporary check by running the existing suite (it must still pass) plus a quick sanity test file `src/components/ui/_smoke.test.tsx`:
```tsx
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select.js";

describe("ui/select smoke", () => {
  it("opens and selects an option under jsdom", async () => {
    const user = userEvent.setup();
    let value = "a";
    render(
      <Select value={value} onValueChange={(v) => { value = v; }}>
        <SelectTrigger aria-label="smoke"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="a">A</SelectItem>
          <SelectItem value="b">B</SelectItem>
        </SelectContent>
      </Select>,
    );
    await user.click(screen.getByLabelText("smoke"));
    await user.click(await screen.findByText("B"));
    expect(value).toBe("b");
  });
});
```

- [ ] **Step 6: Run the smoke test**

Run: `cd packages/client && npx vitest run src/components/ui/_smoke.test.tsx`
Expected: PASS. If Radix throws on a missing DOM API, add the corresponding no-op polyfill to `vitest.setup.ts` and re-run. Once green, delete `_smoke.test.tsx` (it was a harness probe).

- [ ] **Step 7: Commit**

```bash
git add packages/client/src/components/ui packages/client/vitest.setup.ts packages/client/package.json
git commit -m "feat(desktop): vendor shadcn primitives and add jsdom polyfills for Radix"
```

---

## Task A3: Foundation acceptance gate

- [ ] **Step 1: Full unit + typecheck**

Run: `cd packages/client && npx tsc --noEmit && npx vitest run`
Expected: PASS (188 tests; no app component changed yet).

- [ ] **Step 2: e2e + screenshots unchanged**

Run: `pnpm --filter @cadre/client test:e2e && pnpm --filter @cadre/client screenshots`
Expected: 11 e2e pass; screenshots regenerate identically (no visual diff vs prior).

No commit (verification only). If anything fails here, stop and fix before Phase B.

---

# PHASE B — Settings surface

## Task B1: Migrate `Modal` to shadcn Dialog (keep its API)

**Files:**
- Modify: `packages/client/src/components/Modal.tsx`
- Modify: `packages/client/src/components/Modal.test.tsx`
- Modify: `packages/client/src/components/SettingsModal.tsx` (close button → shadcn Button; no structural change)

- [ ] **Step 1: Rewrite `Modal.test.tsx` for Radix Dialog semantics**

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Modal } from "./Modal.js";

describe("Modal", () => {
  it("renders nothing when closed", () => {
    render(<Modal open={false} title="X" onClose={vi.fn()}><p>body</p></Modal>);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders a labelled dialog with children when open", () => {
    render(<Modal open title="Settings" onClose={vi.fn()}><p>body</p></Modal>);
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeDefined();
    expect(screen.getByText("body")).toBeDefined();
  });

  it("calls onClose when Radix requests close (Escape)", () => {
    const onClose = vi.fn();
    render(<Modal open title="Settings" onClose={onClose}><p>body</p></Modal>);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd packages/client && npx vitest run src/components/Modal.test.tsx`
Expected: FAIL (current Modal has no accessible name wired through `DialogTitle`; the name query / Escape-through-Radix differs).

- [ ] **Step 3: Reimplement `Modal.tsx` over shadcn Dialog**

```tsx
import { type ReactNode } from "react";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog.js";

export function Modal({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-h-[80vh] overflow-hidden p-0">
        {/* The hosted content provides its own visible header; expose an accessible
            name for the dialog without rendering a duplicate heading. */}
        <DialogTitle className="sr-only">{title}</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  );
}
```

- [ ] **Step 4: Keep SettingsModal's own close button (shadcn Button)**

In `SettingsModal.tsx`, replace the bare `<button aria-label="close settings" ...>&times;</button>` with a shadcn Button keeping the label:
```tsx
import { Button } from "./ui/button.js";
// ...
<Button variant="ghost" size="icon" aria-label="close settings" onClick={onClose}>
  <span aria-hidden>&times;</span>
</Button>
```
No other structural change to `SettingsModal`.

- [ ] **Step 5: Run Modal + SettingsModal tests**

Run: `cd packages/client && npx vitest run src/components/Modal.test.tsx src/components/SettingsModal.test.tsx`
Expected: PASS. (SettingsModal.test still finds `aria-label="close settings"` and switches sections.)

- [ ] **Step 6: Commit**

```bash
git add packages/client/src/components/Modal.tsx packages/client/src/components/Modal.test.tsx packages/client/src/components/SettingsModal.tsx
git commit -m "refactor(desktop): back Modal with shadcn Dialog"
```

---

## Task B2: AppearanceSettings → shadcn Select/Button

**Files:**
- Modify: `packages/client/src/components/settings/AppearanceSettings.tsx`
- Modify: `packages/client/src/components/settings/AppearanceSettings.test.tsx`

- [ ] **Step 1: Rewrite the test to drive Radix Selects via userEvent**

```tsx
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppearanceSettings } from "./AppearanceSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import { BUILTIN_THEMES } from "../../theme/builtins/index.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

describe("AppearanceSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("switches theme, mode, and font through the store", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setAvailableThemes(BUILTIN_THEMES);
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AppearanceSettings />
      </AppProvider>,
    );

    await user.click(screen.getByLabelText("theme"));
    await user.click(await screen.findByText("Warm Refined"));
    expect(store.getState().themeId).toBe("warm-refined");

    await user.click(screen.getByRole("button", { name: "dark" }));
    expect(store.getState().themeMode).toBe("dark");

    await user.click(screen.getByLabelText("display font"));
    await user.click(await screen.findByText("Instrument Serif"));
    expect(store.getState().fonts.display).toBe("Instrument Serif");

    expect(screen.getByRole("button", { name: /export theme/i })).toBeDefined();
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd packages/client && npx vitest run src/components/settings/AppearanceSettings.test.tsx`
Expected: FAIL (native `<select>` has no trigger to click by that label in the Radix sense / clicking option text does nothing).

- [ ] **Step 3: Reimplement with shadcn Select + Button**

```tsx
import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../../react/context.js";
import { exportTheme } from "../../theme/tauriThemes.js";
import type { ThemeMode } from "../../theme/schema.js";
import { AVAILABLE_FONTS } from "../../theme/fonts.js";
import { Button } from "../ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";

const MODES: ThemeMode[] = ["light", "dark", "system"];

export function AppearanceSettings() {
  const themes = useSessionState(useShallow((s) => s.availableThemes.map((t) => [t.id, t.name] as const)));
  const themeId = useSessionState((s) => s.themeId);
  const mode = useSessionState((s) => s.themeMode);
  const setThemeId = useSessionState((s) => s.setThemeId);
  const setThemeMode = useSessionState((s) => s.setThemeMode);
  const fonts = useSessionState((s) => s.fonts);
  const setFonts = useSessionState((s) => s.setFonts);
  const active = useSessionState((s) => s.availableThemes.find((t) => t.id === s.themeId));

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">Theme</div>
        <Select value={themeId} onValueChange={setThemeId}>
          <SelectTrigger aria-label="theme" className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            {themes.map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>

      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">Mode</div>
        <div className="flex w-fit gap-1">
          {MODES.map((m) => (
            <Button
              key={m}
              size="sm"
              variant={mode === m ? "default" : "outline"}
              className="capitalize"
              onClick={() => setThemeMode(m)}
            >
              {m}
            </Button>
          ))}
        </div>
      </div>

      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">Fonts</div>
        <div className="flex flex-col gap-2">
          {(["display", "body", "mono"] as const).map((role) => (
            <div key={role} className="flex items-center justify-between gap-2">
              <span className="text-xs capitalize text-muted-foreground">{role}</span>
              <Select value={fonts[role]} onValueChange={(v) => setFonts({ ...fonts, [role]: v })}>
                <SelectTrigger aria-label={`${role} font`} className="w-48"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {AVAILABLE_FONTS[role].map((f) => <SelectItem key={f} value={f}>{f}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          ))}
        </div>
      </div>

      <div>
        <Button variant="outline" size="sm" onClick={() => active && void exportTheme(active).catch(() => {})}>
          Export theme
        </Button>
      </div>
    </div>
  );
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd packages/client && npx vitest run src/components/settings/AppearanceSettings.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/settings/AppearanceSettings.tsx packages/client/src/components/settings/AppearanceSettings.test.tsx
git commit -m "refactor(desktop): move Appearance controls to shadcn Select/Button"
```

---

## Task B3: ConnectionSettings → shadcn Input/Switch/Label

**Files:**
- Modify: `packages/client/src/components/settings/ConnectionSettings.tsx`
- Modify: `packages/client/src/components/settings/ConnectionSettings.test.tsx`

- [ ] **Step 1: Rewrite the test (Input via userEvent; Switch via click)**

```tsx
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ConnectionSettings } from "./ConnectionSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

describe("ConnectionSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("edits daemon URL and display name through the store", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><ConnectionSettings /></AppProvider>);
    fireEvent.change(screen.getByLabelText("daemon url"), { target: { value: "ws://10.0.0.2:7878" } });
    expect(store.getState().daemonUrl).toBe("ws://10.0.0.2:7878");
    fireEvent.change(screen.getByLabelText("display name"), { target: { value: "Ada" } });
    expect(store.getState().name).toBe("Ada");
  });

  it("shows relay-only switch only when enrolled and writes through the store", () => {
    const store = createSessionStore();
    const { rerender } = render(<AppProvider value={{ store, controller: noop() }}><ConnectionSettings /></AppProvider>);
    expect(screen.queryByLabelText(/relay-only/i)).toBeNull();
    store.getState().setRelayUser({ relayUrl: "http://relay.test", userId: "u", publicKey: "p", secretKey: "s", displayName: "U" });
    rerender(<AppProvider value={{ store, controller: noop() }}><ConnectionSettings /></AppProvider>);
    fireEvent.click(screen.getByLabelText(/relay-only/i));
    expect(store.getState().relayUser?.relayOnly).toBe(true);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd packages/client && npx vitest run src/components/settings/ConnectionSettings.test.tsx`
Expected: PASS for input test but the relay-only test may still pass against the old checkbox — that's fine; this task is a refactor. Proceed to implement; both must pass after.

- [ ] **Step 3: Reimplement with shadcn Input/Switch/Label**

```tsx
import { useSessionState } from "../../react/context.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";
import { Switch } from "../ui/switch.js";

const TRANSPORT_LABEL: Record<string, string> = { p2p: "P2P", relay: "Relay", direct: "Direct" };

export function ConnectionSettings() {
  const daemonUrl = useSessionState((s) => s.daemonUrl);
  const setDaemonUrl = useSessionState((s) => s.setDaemonUrl);
  const name = useSessionState((s) => s.name);
  const setName = useSessionState((s) => s.setName);
  const connection = useSessionState((s) => s.connection);
  const transportMode = useSessionState((s) => s.transportMode);
  const relayUser = useSessionState((s) => s.relayUser);
  const setRelayUser = useSessionState((s) => s.setRelayUser);
  const transportLabel = transportMode ? (TRANSPORT_LABEL[transportMode.mode] ?? "Direct") : "—";

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-col gap-1">
        <Label htmlFor="settings-daemon-url" className="text-xs font-medium text-muted-foreground">Daemon URL</Label>
        <Input id="settings-daemon-url" aria-label="daemon url" value={daemonUrl} onChange={(e) => setDaemonUrl(e.target.value)} />
        {connection === "connected" ? <span className="text-[10px] text-muted-foreground">Changes apply on next connect.</span> : null}
      </div>

      <div className="flex flex-col gap-1">
        <Label htmlFor="settings-display-name" className="text-xs font-medium text-muted-foreground">Display name</Label>
        <Input id="settings-display-name" aria-label="display name" value={name} onChange={(e) => setName(e.target.value)} />
      </div>

      {relayUser ? (
        <div className="flex items-center gap-2">
          <Switch
            id="settings-relay-only"
            checked={relayUser.relayOnly ?? false}
            onCheckedChange={(checked) => setRelayUser({ ...relayUser, relayOnly: checked })}
            aria-label="relay-only (hide IP from peers)"
          />
          <Label htmlFor="settings-relay-only" className="text-xs text-muted-foreground">Relay-only (hide IP from peers)</Label>
        </div>
      ) : null}

      <div className="text-xs text-muted-foreground">
        Status: <span className="text-foreground">{connection}</span> · Transport: <span className="text-foreground">{transportLabel}</span>
      </div>
    </div>
  );
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd packages/client && npx vitest run src/components/settings/ConnectionSettings.test.tsx`
Expected: PASS (2 tests). `getByLabelText(/relay-only/i)` resolves the Switch by its `aria-label`.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/settings/ConnectionSettings.tsx packages/client/src/components/settings/ConnectionSettings.test.tsx
git commit -m "refactor(desktop): move Connection controls to shadcn Input/Switch"
```

---

## Task B4: KeybindingsSettings → shadcn Button

**Files:**
- Modify: `packages/client/src/components/settings/KeybindingsSettings.tsx`

- [ ] **Step 1: Swap the rebind + reset buttons for shadcn Button (no logic change)**

Add `import { Button } from "../ui/button.js";` and replace the two `<button>` elements with `Button`, preserving `aria-label`/text and handlers:
```tsx
<Button
  variant="outline"
  size="sm"
  aria-label={`rebind ${label}`}
  className="min-w-[120px] font-mono"
  onClick={() => setListening(key)}
  onKeyDown={(e) => { if (listening === key) capture(e, key); }}
>
  {listening === key ? "Press keys…" : keybindings[key]}
</Button>
```
and:
```tsx
<Button variant="outline" size="sm" onClick={() => setKeybindings(DEFAULT_KEYBINDINGS)}>Reset to defaults</Button>
```
Keep the surrounding layout, `ROWS`, `MODIFIERS`, and `capture()` unchanged.

- [ ] **Step 2: Run the existing test**

Run: `cd packages/client && npx vitest run src/components/settings/KeybindingsSettings.test.tsx`
Expected: PASS (queries are `getByLabelText("rebind Navigate back")` and `getByRole("button", { name: /reset to defaults/i })`, both still match).

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/components/settings/KeybindingsSettings.tsx
git commit -m "refactor(desktop): move Keybindings buttons to shadcn Button"
```

---

## Task B5: Phase B acceptance

- [ ] **Step 1:** Run `cd packages/client && npx tsc --noEmit && npx vitest run` → PASS.
- [ ] **Step 2:** Run `pnpm --filter @cadre/client test:e2e` → 11 pass (settings interaction test still opens the modal, switches sections, toggles dark).
- [ ] **Step 3:** Run `pnpm --filter @cadre/client screenshots`; Read `settings-appearance.png`, `settings-connection.png`, `settings-keybindings.png`, `settings-about.png` and confirm controls render correctly (Select triggers, Switch, Buttons) with no visual regression. No commit.

---

# PHASE C — Top bar + sidebar

## Task C1: ConnectionBar buttons → shadcn Button

**Files:**
- Modify: `packages/client/src/components/ConnectionBar.tsx`

- [ ] **Step 1: Replace Connect/Disconnect `<button>`s with shadcn Button**

Add `import { Button } from "./ui/button.js";`. Replace the Disconnect button with `<Button variant="outline" size="sm" onClick={() => void controller.disconnect()}>Disconnect</Button>` and the Connect button with `<Button size="sm" onClick={() => void controller.connect()}>Connect</Button>`. Leave the logo, status dot, url, transport badge, `RelayControls`, and error span unchanged.

- [ ] **Step 2: Run the broad component test + typecheck**

Run: `cd packages/client && npx tsc --noEmit && npx vitest run src/components/components.test.tsx`
Expected: PASS (Connect/Disconnect still found by button text).

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/components/ConnectionBar.tsx
git commit -m "refactor(desktop): move ConnectionBar actions to shadcn Button"
```

---

## Task C2: WorkspaceSidebar selects/buttons → shadcn

**Files:**
- Modify: `packages/client/src/components/WorkspaceSidebar.tsx`
- Modify: `packages/client/src/components/WorkspaceSidebar.test.tsx` (only if it drives the workspace `<select>` via `fireEvent.change`)

- [ ] **Step 1: Known test impact**

`WorkspaceSidebar.test.tsx` does **not** drive the "active workspace" select (only `getByText`/click on projects/worktrees), so migrating it to `Select` is test-safe. It **does** drive the `AddProjectRow` machine select at one line:
```tsx
fireEvent.change(screen.getByLabelText(/project machine/i), { target: { value: "m-1" } });
```
That line must be rewritten in Step 3 once the machine select becomes a shadcn `Select`. (The worktree Merge/Discard tests are handled in Task D4, not here.)

- [ ] **Step 2: Migrate controls, preserving aria-labels**

In `WorkspaceSidebar.tsx`:
- Add `import { Button } from "./ui/button.js";` and `import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";`.
- Workspace selector: replace the `<select aria-label="active workspace">` with:
  ```tsx
  <Select value={activeWorkspaceId ?? "__all__"} onValueChange={(v) => setActiveWorkspace(v === "__all__" ? undefined : v)}>
    <SelectTrigger aria-label="active workspace" className="h-7 flex-1 text-xs"><SelectValue /></SelectTrigger>
    <SelectContent>
      <SelectItem value="__all__">All projects</SelectItem>
      {workspaces.map((w) => <SelectItem key={w.id} value={w.id}>{w.name}</SelectItem>)}
    </SelectContent>
  </Select>
  ```
  (Radix `SelectItem` cannot use an empty-string value, so the "All projects" sentinel is `"__all__"`.)
- New-workspace `+`: `<Button variant="outline" size="icon" aria-label="new workspace" className="h-7 w-7" onClick={() => createWorkspace(\`Workspace ${workspaces.length + 1}\`)}>+</Button>`.
- `⚙ Settings` footer button → `<Button variant="ghost" aria-label="open settings" className="justify-start gap-2 rounded-none border-t border-border" onClick={() => onOpenSettings?.()}><span aria-hidden>⚙</span> Settings</Button>`.
- In `AddProjectRow`: the `Add project...` trigger → `Button variant="outline" size="sm"` (keep text); the machine `<select aria-label="project machine">` → shadcn `Select` (sentinel not needed; values are `"local"` + machine ids); Cancel/Add → `Button`. Keep all `aria-label`s and the `addProject` call.

- [ ] **Step 3: Rewrite the `project machine` select interaction in the sidebar test**

Make the "adds a project on the chosen machine" test `async`, add `import userEvent from "@testing-library/user-event";`, and replace:
```tsx
fireEvent.change(screen.getByLabelText(/project machine/i), { target: { value: "m-1" } });
```
with:
```tsx
const user = userEvent.setup();
await user.click(screen.getByLabelText(/project machine/i));
await user.click(await screen.findByText(/m-1|dev-box/i)); // the machine option label
```
(Use whichever option label the test seeds — match the machine's display name. The `project path` input still uses `fireEvent.change`, and the `Add` button assertion is unchanged.)

- [ ] **Step 4: Run sidebar tests + typecheck**

Run: `cd packages/client && npx tsc --noEmit && npx vitest run src/components/WorkspaceSidebar.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/WorkspaceSidebar.tsx packages/client/src/components/WorkspaceSidebar.test.tsx
git commit -m "refactor(desktop): move sidebar workspace controls to shadcn Select/Button"
```

---

## Task C3: Phase C acceptance

- [ ] **Step 1:** `cd packages/client && npx tsc --noEmit && npx vitest run` → PASS.
- [ ] **Step 2:** `pnpm --filter @cadre/client test:e2e` → pass.
- [ ] **Step 3:** `pnpm --filter @cadre/client screenshots`; Read `connected-empty.png` and `multi-machine-roster.png`; confirm top bar + sidebar render with shadcn controls, no drift. No commit.

---

# PHASE D — Dialogs & menus

## Task D1: ShareDialog → shadcn Dialog + Select/Input/Button

**Files:**
- Modify: `packages/client/src/components/ShareDialog.tsx`
- Modify: `packages/client/src/components/ShareDialog.test.tsx`

- [ ] **Step 1: Rewrite the test's role selection to userEvent**

In `ShareDialog.test.tsx`, the first test changes the role select. Replace:
```tsx
fireEvent.change(screen.getByLabelText(/share role/i), { target: { value: "observer" } });
```
with:
```tsx
await user.click(screen.getByLabelText(/share role/i));
await user.click(await screen.findByText("observer"));
```
Add `import userEvent from "@testing-library/user-event";` and `const user = userEvent.setup();` at the start of each test, make the test fns `async`, and keep the userId `fireEvent.change` (Input still supports it) and the `Share` button click + `waitFor` assertions unchanged.

- [ ] **Step 2: Run to verify it fails**

Run: `cd packages/client && npx vitest run src/components/ShareDialog.test.tsx`
Expected: FAIL (native select interaction path gone / Radix not yet wired).

- [ ] **Step 3: Reimplement ShareDialog over shadcn Dialog**

Keep props `{ machineId, onClose, fetchImpl }`, the `relayUser`/`submit()` logic, and all `aria-label`s. Render:
```tsx
import { useState } from "react";
import { relayAuthenticate } from "@cadre/transport/client";
import type { ShareRole } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

export function ShareDialog({ machineId, onClose, fetchImpl }: { machineId: string; onClose: () => void; fetchImpl?: typeof fetch }) {
  const relayUser = useSessionState((s) => s.relayUser);
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState<ShareRole>("collaborator");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!relayUser || !userId.trim()) return;
    setError(undefined);
    setBusy(true);
    const doFetch = fetchImpl ?? fetch;
    try {
      const token = await relayAuthenticate(relayUser.relayUrl, relayUser.publicKey, relayUser.secretKey, doFetch);
      const res = await doFetch(`${relayUser.relayUrl}/machines/${machineId}/shares`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ userId: userId.trim(), role }),
      });
      if (!res.ok) throw new Error(`share failed: ${res.status}`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-sm">
        <DialogHeader>
          <DialogTitle className="text-sm">Share machine {machineId}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-2 text-sm">
          <Label htmlFor={`share-user-${machineId}`} className="text-xs">Share with user</Label>
          <Input id={`share-user-${machineId}`} aria-label="share with user" placeholder="userId" value={userId} onChange={(e) => setUserId(e.target.value)} />
          <Label htmlFor={`share-role-${machineId}`} className="text-xs">Role</Label>
          <Select value={role} onValueChange={(v) => setRole(v as ShareRole)}>
            <SelectTrigger id={`share-role-${machineId}`} aria-label="share role"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="collaborator">collaborator</SelectItem>
              <SelectItem value="observer">observer</SelectItem>
            </SelectContent>
          </Select>
          <Button disabled={busy || !userId.trim() || !relayUser} onClick={() => void submit()}>Share</Button>
          {error ? <p className="text-[10px] text-destructive">{error}</p> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd packages/client && npx vitest run src/components/ShareDialog.test.tsx`
Expected: PASS (both tests).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/ShareDialog.tsx packages/client/src/components/ShareDialog.test.tsx
git commit -m "refactor(desktop): move ShareDialog to shadcn Dialog/Select"
```

---

## Task D2: SpawnFlow → shadcn Dialog + Select/Button

**Files:**
- Modify: `packages/client/src/components/SpawnFlow.tsx`

- [ ] **Step 1: Reimplement SpawnFlow over shadcn Dialog**

Keep props `{ project, onClose }`, `buildTarget()`, state, and all `aria-label`s (`vendor`, `permissions`, `run in`, `close flow` no longer needed since Dialog provides close — but suppress default and keep a labelled close is optional; here we rely on overlay/Esc + the Spawn action). Implementation:
```tsx
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import type { ProjectInfo, SpawnTargetMsg, Vendor } from "@cadre/protocol";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

type PermissionMode = "prompt" | "allow";

export function SpawnFlow({ project, onClose }: { project: ProjectInfo; onClose: () => void }) {
  const controller = useController();
  const worktrees = useSessionState(useShallow((s) => s.worktrees.get(project.projectId) ?? []));
  const hasIsolation = project.vcs.capabilities.isolation !== "none";
  const [vendor, setVendor] = useState<Vendor>("claude");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("prompt");
  const [runIn, setRunIn] = useState("worktree.new");

  function buildTarget(): SpawnTargetMsg {
    if (!hasIsolation) return { kind: "project", projectId: project.projectId };
    if (runIn === "worktree.new") {
      return project.defaultRef
        ? { kind: "worktree.new", projectId: project.projectId, base: project.defaultRef }
        : { kind: "worktree.new", projectId: project.projectId };
    }
    const [, worktreeId = ""] = runIn.split(":");
    return { kind: "worktree.existing", worktreeId };
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-sm">
        <DialogHeader><DialogTitle className="text-sm">Spawn in {project.name}</DialogTitle></DialogHeader>
        <div className="flex flex-col gap-2 text-sm">
          <Label className="text-xs">Vendor</Label>
          <Select value={vendor} onValueChange={(v) => setVendor(v as Vendor)}>
            <SelectTrigger aria-label="vendor"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="claude">claude</SelectItem>
              <SelectItem value="codex">codex</SelectItem>
            </SelectContent>
          </Select>
          <Label className="text-xs">Permissions</Label>
          <Select value={permissionMode} onValueChange={(v) => setPermissionMode(v as PermissionMode)}>
            <SelectTrigger aria-label="permissions"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="prompt">prompt</SelectItem>
              <SelectItem value="allow">allow</SelectItem>
            </SelectContent>
          </Select>
          {hasIsolation ? (
            <>
              <Label className="text-xs">Run in</Label>
              <Select value={runIn} onValueChange={setRunIn}>
                <SelectTrigger aria-label="run in"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="worktree.new">new {project.vcs.refKind} from {project.defaultRef ?? "default"}</SelectItem>
                  {worktrees.map((w) => (
                    <SelectItem key={w.worktreeId} value={`worktree.existing:${w.worktreeId}`}>
                      {w.ref}{w.isPrimary ? " (primary)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          ) : null}
          <Button onClick={() => { controller.spawnTo(buildTarget(), vendor, {}); onClose(); }}>Spawn</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
```

- [ ] **Step 2: Rewrite the one select-driven assertion in `SpawnFlow.test.tsx`**

`SpawnFlow.test.tsx` has exactly one native-select interaction (the "spawns into an existing worktree when selected" test). Make that test `async`, add `import userEvent from "@testing-library/user-event";`, and replace:
```tsx
fireEvent.change(screen.getByLabelText(/run in/i), { target: { value: "worktree.existing:w-1" } });
```
with:
```tsx
const user = userEvent.setup();
await user.click(screen.getByLabelText(/run in/i));
await user.click(await screen.findByText("main (primary)")); // the w-1 option (ref "main", isPrimary)
```
Leave the other two tests unchanged (they only click Spawn / assert `queryByLabelText(/run in/i)` is null for the plain project — both still hold).

- [ ] **Step 3: Typecheck + run SpawnFlow + broad component tests**

Run: `cd packages/client && npx tsc --noEmit && npx vitest run src/components/SpawnFlow.test.tsx src/components/components.test.tsx`
Expected: PASS (3 SpawnFlow tests + components suite).

- [ ] **Step 4: Commit**

```bash
git add packages/client/src/components/SpawnFlow.tsx packages/client/src/components/SpawnFlow.test.tsx
git commit -m "refactor(desktop): move SpawnFlow to shadcn Dialog/Select"
```

---

## Task D3: RelayControls panel → shadcn Popover + Switch/Button

**Files:**
- Modify: `packages/client/src/components/RelayControls.tsx`
- Modify: `packages/client/src/components/RelayControls.test.tsx` (only if needed)

- [ ] **Step 1: Convert the open/closed panel to a Popover**

Replace the hand-rolled `useState(open)` + absolute panel with shadcn `Popover`:
```tsx
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.js";
import { Button } from "./ui/button.js";
import { Switch } from "./ui/switch.js";
// ...
return (
  <Popover>
    <PopoverTrigger asChild>
      <Button type="button" variant="outline" size="sm">Relay</Button>
    </PopoverTrigger>
    <PopoverContent align="end" className="w-72">
      {/* the existing relayUser ? (...) : (enroll form) body, unchanged except: */}
      {/* - relay-only checkbox -> <Switch checked={relayUser.relayOnly ?? false} onCheckedChange={(c) => setRelayUser({ ...relayUser, relayOnly: c })} aria-label="relay-only (hide IP from peers)" /> with a Label */}
      {/* - inner Connect / Join buttons -> <Button size="sm"> keeping text */}
    </PopoverContent>
  </Popover>
);
```
Keep the `fetchImpl` prop/seam, the `join()` logic, the machine roster `<ul>`, `SharePanel` mount, and all visible text. Remove the now-unused `open`/`setOpen` state.

- [ ] **Step 2: Check the scenario opener still works**

`registry.tsx`'s `OpenRelayControls` clicks the first `button` inside the host to open the panel. The `PopoverTrigger asChild` renders a `Button` (a `<button>`), so the existing `host.current?.querySelector("button")?.click()` still opens it. No registry change required.

- [ ] **Step 3: Run RelayControls tests + relay scenarios**

Run: `cd packages/client && npx tsc --noEmit && npx vitest run src/components/RelayControls.test.tsx`
Expected: PASS. If the test asserted the panel appears immediately after clicking "Relay" and Radix Popover needs a tick, wrap the assertion in `await screen.findBy…`. Adjust only as needed.

- [ ] **Step 4: Commit**

```bash
git add packages/client/src/components/RelayControls.tsx packages/client/src/components/RelayControls.test.tsx
git commit -m "refactor(desktop): move RelayControls to shadcn Popover"
```

---

## Task D4: Worktree overflow menu → shadcn DropdownMenu

**Files:**
- Modify: `packages/client/src/components/WorkspaceSidebar.tsx`
- Modify: `packages/client/e2e/interactions.spec.ts`

- [ ] **Step 1: Replace inline Merge/Discard hover buttons with a `⋯` DropdownMenu**

In the worktree row of `ProjectBlock`, replace the hover `Merge`/`Discard` buttons block with:
```tsx
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.js";
import { Button } from "./ui/button.js";
// ... inside the row, where the buttons were:
{(project.vcs.capabilities.merge || !worktree.isPrimary) ? (
  <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" size="icon" aria-label={`worktree actions ${worktree.ref}`} className="ml-auto h-5 w-5 opacity-0 group-hover:opacity-100">⋯</Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      {project.vcs.capabilities.merge ? (
        <DropdownMenuItem aria-label={`merge ${worktree.ref}`} onSelect={() => controller.mergeWorktree(worktree.worktreeId)}>Merge</DropdownMenuItem>
      ) : null}
      {!worktree.isPrimary ? (
        <DropdownMenuItem aria-label={`discard ${worktree.ref}`} onSelect={() => controller.removeWorktree(worktree.worktreeId)}>Discard</DropdownMenuItem>
      ) : null}
    </DropdownMenuContent>
  </DropdownMenu>
) : null}
```
The trigger `aria-label` is **row-specific** (`worktree actions <ref>`) so tests/e2e can open a particular row's menu. Keep the rest of the row (status dot, ref, changed-file badge) unchanged.

- [ ] **Step 1b: Rewrite the worktree-action assertions in `WorkspaceSidebar.test.tsx`**

The Merge/Discard items now live inside a closed menu, so the existing tests that query `getByLabelText(/discard feat\/x/i)` / `/merge feat\/x/i` directly must open the row's menu first. Make those tests `async`, add `import userEvent from "@testing-library/user-event";`, and update them following this pattern (for the "non-primary worktree shows Discard; primary worktree does not" test):
```tsx
const user = userEvent.setup();
// ...render...
await user.click(screen.getByLabelText(/worktree actions feat\/x/i));      // open the feat/x row menu
await user.click(screen.getByLabelText(/discard feat\/x/i));               // click its Discard item
expect(controller.removeWorktree).toHaveBeenCalledWith("w-2");
// primary "main" row: its menu has no Discard item
await user.click(screen.getByLabelText(/worktree actions main/i));
expect(screen.queryByLabelText(/discard main/i)).toBeNull();
```
Apply the same "open the row menu, then query the item" change to the sibling test that asserts `merge feat/x` is absent for a no-merge project (open `worktree actions feat/x` first, then `queryByLabelText(/merge feat\/x/i)` is null). If a no-merge + primary worktree has no trigger at all (the `(merge || !isPrimary)` guard is false), assert `queryByLabelText(/worktree actions <ref>/i)` is null instead.

- [ ] **Step 2: Add an e2e guard for the overflow menu**

The `multi-machine-roster` scenario renders worktree rows. Append to `e2e/interactions.spec.ts`:
```ts
test("worktree overflow menu triggers merge", async ({ page }) => {
  await gotoScenario(page, "multi-machine-roster");
  const trigger = page.getByRole("button", { name: /worktree actions/i }).first();
  await trigger.click();
  const merge = page.getByRole("menuitem", { name: /merge/i });
  if (await merge.count()) {
    await merge.first().click();
    // merge dispatches through the controller; assert the menu closed without error
    await expect(page.getByRole("menuitem", { name: /merge/i })).toHaveCount(0);
  }
});
```
(If the scenario's projects expose no merge-capable worktree, the guard no-ops; this still exercises opening the menu. If you can seed a merge-capable worktree in `multi-machine-roster`, prefer asserting the sent frame via `window.__cadreScenario`.)

- [ ] **Step 3: Run sidebar unit tests + the new e2e**

Run: `cd packages/client && npx tsc --noEmit && npx vitest run src/components/WorkspaceSidebar.test.tsx`
Then: `pnpm --filter @cadre/client test:e2e`
Expected: PASS. (The `WorkspaceSidebar.test.tsx` worktree-action assertions were rewritten in Step 1b to open the row menu first.)

- [ ] **Step 4: Commit**

```bash
git add packages/client/src/components/WorkspaceSidebar.tsx packages/client/e2e/interactions.spec.ts
git commit -m "feat(desktop): worktree row actions in a shadcn DropdownMenu"
```

---

## Task D5: Phase D acceptance + final verification

- [ ] **Step 1:** `cd packages/client && npx tsc --noEmit && npx vitest run` → PASS.
- [ ] **Step 2:** `pnpm --filter @cadre/client test:e2e` → all pass.
- [ ] **Step 3:** `pnpm --filter @cadre/client screenshots`; Read `share-panel.png`, `relay-picker.png`, `multi-machine-roster.png`, and the four `settings-*.png`; confirm shadcn Dialog/Popover/Select/DropdownMenu render with no visual drift.
- [ ] **Step 4:** Confirm no orphaned imports: `git grep -n "absolute right-0 z-10" src/components` should no longer match RelayControls; `git grep -n "rounded border border-border bg-background p-3 text-sm shadow-lg"` should no longer match ShareDialog/SpawnFlow.

---

## Final self-review checklist (run before declaring done)

- [ ] Every migrated control kept its `aria-label`/accessible name (theme, display font, share with user, share role, vendor, permissions, run in, active workspace, new workspace, open settings, daemon url, display name, relay-only, worktree actions, merge/discard).
- [ ] `tailwindcss-animate` is in `tailwind.config.js` plugins.
- [ ] `components.json` exists; only `add` was used (styles.css/tailwind theme untouched apart from the plugins line).
- [ ] Full suite: `npx tsc --noEmit && npx vitest run && pnpm --filter @cadre/client test:e2e` all green; screenshots reviewed.

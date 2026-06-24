# Settings / Preferences Modal — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `⚙ Settings` entry at the bottom-left of the sidebar that opens a sectioned Settings modal (Appearance, Connection, Keybindings, About), folding today's inline theme/font controls into Appearance.

**Architecture:** A new reusable `Modal` primitive (portal + backdrop + Esc) hosts a `SettingsModal` with a left section rail and a content pane. Four section components are thin views over existing Zustand store actions — no protocol/daemon/store-schema changes. The sidebar becomes a flex column with a pinned footer; `AppShell` owns the modal open-state.

**Tech Stack:** React 18, TypeScript, Tailwind, Zustand, Vitest + @testing-library/react (jsdom), Playwright e2e + scenario screenshots.

Spec: `docs/superpowers/specs/2026-06-24-settings-preferences-modal-design.md`

---

## File structure

**New**
- `packages/client/src/components/Modal.tsx` — reusable modal primitive
- `packages/client/src/components/SettingsModal.tsx` — rail + section switching
- `packages/client/src/components/settings/AppearanceSettings.tsx`
- `packages/client/src/components/settings/ConnectionSettings.tsx`
- `packages/client/src/components/settings/KeybindingsSettings.tsx`
- `packages/client/src/components/settings/AboutSettings.tsx`
- Tests colocated: `Modal.test.tsx`, `SettingsModal.test.tsx`, `settings/AppearanceSettings.test.tsx`, `settings/ConnectionSettings.test.tsx`, `settings/KeybindingsSettings.test.tsx`, `settings/AboutSettings.test.tsx`

**Modified**
- `packages/client/src/components/WorkspaceSidebar.tsx` — flex column + pinned ⚙ footer; optional `onOpenSettings`
- `packages/client/src/components/AppShell.tsx` — own modal open-state, render `SettingsModal`
- `packages/client/src/components/ConnectionBar.tsx` — drop `ThemeControls`
- `packages/client/src/scenarios/registry.tsx` — four new scenarios
- `packages/client/e2e/interactions.spec.ts` — open-settings interaction test

**Deleted**
- `packages/client/src/components/ThemeControls.tsx` and `ThemeControls.test.tsx` (content absorbed into Appearance)

**Test harness pattern** (used by every component test below):
```tsx
import { render, screen, fireEvent } from "@testing-library/react";
import { AppProvider } from "../react/context.js";          // ../../ from settings/
import { createSessionStore } from "../store/store.js";       // ../../ from settings/
import type { Controller } from "../store/controller.js";
const noop = () => ({}) as unknown as Controller;
// render(<AppProvider value={{ store, controller: noop() }}>{node}</AppProvider>)
```
Run tests from the package dir: `cd packages/client`. All commands assume that cwd.

---

## Task 1: Modal primitive

**Files:**
- Create: `packages/client/src/components/Modal.tsx`
- Test: `packages/client/src/components/Modal.test.tsx`

- [ ] **Step 1: Write the failing test**

```tsx
// packages/client/src/components/Modal.test.tsx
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
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog).toBeDefined();
    expect(screen.getByText("body")).toBeDefined();
  });

  it("closes on Escape and on backdrop click but not on card click", () => {
    const onClose = vi.fn();
    render(<Modal open title="Settings" onClose={onClose}><p>body</p></Modal>);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText("body"));
    expect(onClose).toHaveBeenCalledTimes(1); // card click does not close

    const backdrop = screen.getByRole("dialog").parentElement!;
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/components/Modal.test.tsx`
Expected: FAIL (cannot find module `./Modal.js`).

- [ ] **Step 3: Write minimal implementation**

```tsx
// packages/client/src/components/Modal.tsx
import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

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
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", onKey);
    cardRef.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className="max-h-[80vh] overflow-hidden rounded-lg border border-border bg-card shadow-xl outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/components/Modal.test.tsx`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/Modal.tsx packages/client/src/components/Modal.test.tsx
git commit -m "feat(desktop): add reusable Modal primitive"
```

---

## Task 2: AppearanceSettings (absorb ThemeControls)

**Files:**
- Create: `packages/client/src/components/settings/AppearanceSettings.tsx`
- Test: `packages/client/src/components/settings/AppearanceSettings.test.tsx`

- [ ] **Step 1: Write the failing test**

```tsx
// packages/client/src/components/settings/AppearanceSettings.test.tsx
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AppearanceSettings } from "./AppearanceSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import { BUILTIN_THEMES } from "../../theme/builtins/index.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

describe("AppearanceSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("switches theme, mode, and font through the store", () => {
    const store = createSessionStore();
    store.getState().setAvailableThemes(BUILTIN_THEMES);
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AppearanceSettings />
      </AppProvider>,
    );

    expect(screen.getByText("Quiet Editorial")).toBeDefined();
    fireEvent.change(screen.getByLabelText("theme"), { target: { value: "warm-refined" } });
    expect(store.getState().themeId).toBe("warm-refined");

    fireEvent.click(screen.getByText("dark"));
    expect(store.getState().themeMode).toBe("dark");

    fireEvent.change(screen.getByLabelText("display font"), { target: { value: "Instrument Serif" } });
    expect(store.getState().fonts.display).toBe("Instrument Serif");

    expect(screen.getByRole("button", { name: /export theme/i })).toBeDefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/components/settings/AppearanceSettings.test.tsx`
Expected: FAIL (cannot find module `./AppearanceSettings.js`).

- [ ] **Step 3: Write minimal implementation**

```tsx
// packages/client/src/components/settings/AppearanceSettings.tsx
import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../../react/context.js";
import { cn } from "../../lib/utils.js";
import { exportTheme } from "../../theme/tauriThemes.js";
import type { ThemeMode } from "../../theme/schema.js";
import { AVAILABLE_FONTS } from "../../theme/fonts.js";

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
        <select
          aria-label="theme"
          className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs"
          value={themeId}
          onChange={(e) => setThemeId(e.target.value)}
        >
          {themes.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </div>

      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">Mode</div>
        <div className="flex w-fit overflow-hidden rounded-md border border-border text-xs">
          {MODES.map((m) => (
            <button
              key={m}
              className={cn("px-3 py-1 capitalize", mode === m ? "bg-primary text-primary-foreground" : "hover:bg-accent")}
              onClick={() => setThemeMode(m)}
            >
              {m}
            </button>
          ))}
        </div>
      </div>

      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">Fonts</div>
        <div className="flex flex-col gap-2">
          {(["display", "body", "mono"] as const).map((role) => (
            <label key={role} className="flex items-center justify-between gap-2 text-xs">
              <span className="capitalize text-muted-foreground">{role}</span>
              <select
                aria-label={`${role} font`}
                className="rounded-md border border-border bg-background px-2 py-1 text-xs"
                value={fonts[role]}
                onChange={(e) => setFonts({ ...fonts, [role]: e.target.value })}
              >
                {AVAILABLE_FONTS[role].map((f) => <option key={f} value={f}>{f}</option>)}
              </select>
            </label>
          ))}
        </div>
      </div>

      <div>
        <button
          className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
          onClick={() => active && void exportTheme(active).catch(() => {})}
        >
          Export theme
        </button>
      </div>
    </div>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/components/settings/AppearanceSettings.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/settings/AppearanceSettings.tsx packages/client/src/components/settings/AppearanceSettings.test.tsx
git commit -m "feat(desktop): add Appearance settings section"
```

---

## Task 3: ConnectionSettings

**Files:**
- Create: `packages/client/src/components/settings/ConnectionSettings.tsx`
- Test: `packages/client/src/components/settings/ConnectionSettings.test.tsx`

- [ ] **Step 1: Write the failing test**

```tsx
// packages/client/src/components/settings/ConnectionSettings.test.tsx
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
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <ConnectionSettings />
      </AppProvider>,
    );

    fireEvent.change(screen.getByLabelText("daemon url"), { target: { value: "ws://10.0.0.2:7878" } });
    expect(store.getState().daemonUrl).toBe("ws://10.0.0.2:7878");

    fireEvent.change(screen.getByLabelText("display name"), { target: { value: "Ada" } });
    expect(store.getState().name).toBe("Ada");
  });

  it("shows relay-only toggle only when enrolled and writes through the store", () => {
    const store = createSessionStore();
    const { rerender } = render(
      <AppProvider value={{ store, controller: noop() }}>
        <ConnectionSettings />
      </AppProvider>,
    );
    expect(screen.queryByLabelText(/relay-only/i)).toBeNull();

    store.getState().setRelayUser({
      relayUrl: "http://relay.test", userId: "u", publicKey: "p", secretKey: "s", displayName: "U",
    });
    rerender(
      <AppProvider value={{ store, controller: noop() }}>
        <ConnectionSettings />
      </AppProvider>,
    );
    fireEvent.click(screen.getByLabelText(/relay-only/i));
    expect(store.getState().relayUser?.relayOnly).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/components/settings/ConnectionSettings.test.tsx`
Expected: FAIL (cannot find module).

- [ ] **Step 3: Write minimal implementation**

```tsx
// packages/client/src/components/settings/ConnectionSettings.tsx
import { useSessionState } from "../../react/context.js";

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
      <label className="flex flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">Daemon URL</span>
        <input
          aria-label="daemon url"
          className="rounded-md border border-border bg-background px-2 py-1 text-xs"
          value={daemonUrl}
          onChange={(e) => setDaemonUrl(e.target.value)}
        />
        {connection === "connected" ? (
          <span className="text-[10px] text-muted-foreground">Changes apply on next connect.</span>
        ) : null}
      </label>

      <label className="flex flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">Display name</span>
        <input
          aria-label="display name"
          className="rounded-md border border-border bg-background px-2 py-1 text-xs"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>

      {relayUser ? (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={relayUser.relayOnly ?? false}
            onChange={(e) => setRelayUser({ ...relayUser, relayOnly: e.target.checked })}
          />
          Relay-only (hide IP from peers)
        </label>
      ) : null}

      <div className="text-xs text-muted-foreground">
        Status: <span className="text-foreground">{connection}</span> · Transport:{" "}
        <span className="text-foreground">{transportLabel}</span>
      </div>
    </div>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/components/settings/ConnectionSettings.test.tsx`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/settings/ConnectionSettings.tsx packages/client/src/components/settings/ConnectionSettings.test.tsx
git commit -m "feat(desktop): add Connection settings section"
```

---

## Task 4: KeybindingsSettings

**Files:**
- Create: `packages/client/src/components/settings/KeybindingsSettings.tsx`
- Test: `packages/client/src/components/settings/KeybindingsSettings.test.tsx`

- [ ] **Step 1: Write the failing test**

```tsx
// packages/client/src/components/settings/KeybindingsSettings.test.tsx
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { KeybindingsSettings } from "./KeybindingsSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore, DEFAULT_KEYBINDINGS } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

describe("KeybindingsSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("captures a new combo for navigate back", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <KeybindingsSettings />
      </AppProvider>,
    );
    const btn = screen.getByLabelText("rebind Navigate back");
    fireEvent.click(btn);
    // modifier-only is ignored, then a real key binds
    fireEvent.keyDown(btn, { key: "Control", ctrlKey: true });
    fireEvent.keyDown(btn, { key: "k", ctrlKey: true });
    expect(store.getState().keybindings.navBack).toBe("Ctrl+k");
  });

  it("resets to defaults", () => {
    const store = createSessionStore();
    store.getState().setKeybindings({ navBack: "Ctrl+1", navForward: "Ctrl+2" });
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <KeybindingsSettings />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /reset to defaults/i }));
    expect(store.getState().keybindings).toEqual(DEFAULT_KEYBINDINGS);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/components/settings/KeybindingsSettings.test.tsx`
Expected: FAIL (cannot find module).

- [ ] **Step 3: Write minimal implementation**

```tsx
// packages/client/src/components/settings/KeybindingsSettings.tsx
import { useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useSessionState } from "../../react/context.js";
import { eventToCombo } from "../../hooks/useKeybindings.js";
import { DEFAULT_KEYBINDINGS, type KeyBindings } from "../../store/store.js";

const ROWS: { key: keyof KeyBindings; label: string }[] = [
  { key: "navBack", label: "Navigate back" },
  { key: "navForward", label: "Navigate forward" },
];

const MODIFIERS = new Set(["Control", "Alt", "Shift", "Meta"]);

export function KeybindingsSettings() {
  const keybindings = useSessionState((s) => s.keybindings);
  const setKeybindings = useSessionState((s) => s.setKeybindings);
  const [listening, setListening] = useState<keyof KeyBindings | null>(null);

  function capture(e: ReactKeyboardEvent, key: keyof KeyBindings) {
    e.preventDefault();
    if (e.key === "Escape") {
      setListening(null);
      return;
    }
    if (MODIFIERS.has(e.key)) return; // wait for a non-modifier key
    setKeybindings({ ...keybindings, [key]: eventToCombo(e.nativeEvent) });
    setListening(null);
  }

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-col gap-2">
        {ROWS.map(({ key, label }) => (
          <div key={key} className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{label}</span>
            <button
              aria-label={`rebind ${label}`}
              className="min-w-[120px] rounded-md border border-border px-2 py-1 font-mono text-xs hover:bg-accent"
              onClick={() => setListening(key)}
              onKeyDown={(e) => { if (listening === key) capture(e, key); }}
            >
              {listening === key ? "Press keys…" : keybindings[key]}
            </button>
          </div>
        ))}
      </div>
      <div>
        <button
          className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
          onClick={() => setKeybindings(DEFAULT_KEYBINDINGS)}
        >
          Reset to defaults
        </button>
      </div>
    </div>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/components/settings/KeybindingsSettings.test.tsx`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/settings/KeybindingsSettings.tsx packages/client/src/components/settings/KeybindingsSettings.test.tsx
git commit -m "feat(desktop): add Keybindings settings section"
```

---

## Task 5: AboutSettings

**Files:**
- Create: `packages/client/src/components/settings/AboutSettings.tsx`
- Test: `packages/client/src/components/settings/AboutSettings.test.tsx`

- [ ] **Step 1: Write the failing test**

```tsx
// packages/client/src/components/settings/AboutSettings.test.tsx
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { AboutSettings } from "./AboutSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

describe("AboutSettings", () => {
  it("renders the app name and falls back to the dev version outside Tauri", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AboutSettings />
      </AppProvider>,
    );
    expect(screen.getByText("CADRE")).toBeDefined();
    expect(screen.getByText("dev")).toBeDefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/components/settings/AboutSettings.test.tsx`
Expected: FAIL (cannot find module).

- [ ] **Step 3: Write minimal implementation**

```tsx
// packages/client/src/components/settings/AboutSettings.tsx
import { useEffect, useState } from "react";
import { useSessionState } from "../../react/context.js";
import { isTauri } from "../../theme/tauriThemes.js";

export function AboutSettings() {
  const [version, setVersion] = useState("dev");
  const connection = useSessionState((s) => s.connection);
  const transportMode = useSessionState((s) => s.transportMode);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!isTauri()) return;
      try {
        const { getVersion } = await import("@tauri-apps/api/app");
        const v = await getVersion();
        if (!cancelled) setVersion(v);
      } catch {
        /* keep "dev" fallback */
      }
    }
    void load();
    return () => { cancelled = true; };
  }, []);

  return (
    <div className="flex flex-col gap-3 text-sm">
      <div>
        <div className="font-display text-lg font-semibold tracking-tight">CADRE</div>
        <div className="text-xs text-muted-foreground">
          Multi-agent, multi-machine, multi-human control plane for Claude Code / Codex.
        </div>
      </div>
      <div className="text-xs text-muted-foreground">
        Version <span className="font-mono text-foreground">{version}</span>
      </div>
      <div className="text-xs text-muted-foreground">
        Connection <span className="text-foreground">{connection}</span>
        {transportMode ? <> · {transportMode.mode}</> : null}
      </div>
    </div>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/components/settings/AboutSettings.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/settings/AboutSettings.tsx packages/client/src/components/settings/AboutSettings.test.tsx
git commit -m "feat(desktop): add About settings section"
```

---

## Task 6: SettingsModal (rail + section switching)

**Files:**
- Create: `packages/client/src/components/SettingsModal.tsx`
- Test: `packages/client/src/components/SettingsModal.test.tsx`

- [ ] **Step 1: Write the failing test**

```tsx
// packages/client/src/components/SettingsModal.test.tsx
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { SettingsModal } from "./SettingsModal.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import { BUILTIN_THEMES } from "../theme/builtins/index.js";
import type { Controller } from "../store/controller.js";

const noop = () => ({}) as unknown as Controller;

function renderModal(open: boolean, onClose = vi.fn()) {
  const store = createSessionStore();
  store.getState().setAvailableThemes(BUILTIN_THEMES);
  render(
    <AppProvider value={{ store, controller: noop() }}>
      <SettingsModal open={open} onClose={onClose} />
    </AppProvider>,
  );
  return { onClose };
}

describe("SettingsModal", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("defaults to Appearance and switches sections via the rail", () => {
    renderModal(true);
    expect(screen.getByLabelText("theme")).toBeDefined(); // Appearance content
    fireEvent.click(screen.getByRole("button", { name: "Connection" }));
    expect(screen.getByLabelText("daemon url")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "About" }));
    expect(screen.getByText("CADRE")).toBeDefined();
  });

  it("invokes onClose from the close button", () => {
    const { onClose } = renderModal(true);
    fireEvent.click(screen.getByLabelText("close settings"));
    expect(onClose).toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/components/SettingsModal.test.tsx`
Expected: FAIL (cannot find module).

- [ ] **Step 3: Write minimal implementation**

```tsx
// packages/client/src/components/SettingsModal.tsx
import { useEffect, useState } from "react";
import { Modal } from "./Modal.js";
import { cn } from "../lib/utils.js";
import { AppearanceSettings } from "./settings/AppearanceSettings.js";
import { ConnectionSettings } from "./settings/ConnectionSettings.js";
import { KeybindingsSettings } from "./settings/KeybindingsSettings.js";
import { AboutSettings } from "./settings/AboutSettings.js";

export type SettingsSection = "appearance" | "connection" | "keybindings" | "about";

const SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: "appearance", label: "Appearance" },
  { id: "connection", label: "Connection" },
  { id: "keybindings", label: "Keybindings" },
  { id: "about", label: "About" },
];

export function SettingsModal({
  open,
  onClose,
  initialSection = "appearance",
}: {
  open: boolean;
  onClose: () => void;
  initialSection?: SettingsSection;
}) {
  const [section, setSection] = useState<SettingsSection>(initialSection);
  useEffect(() => {
    if (open) setSection(initialSection);
  }, [open, initialSection]);

  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];

  return (
    <Modal open={open} title="Settings" onClose={onClose}>
      <div className="flex h-[380px] w-[600px] max-w-[90vw]">
        <nav aria-label="settings sections" className="w-40 shrink-0 border-r border-border bg-background/40 p-2">
          <div className="px-2 pb-2 text-sm font-semibold">Settings</div>
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              aria-current={s.id === section ? "page" : undefined}
              className={cn("w-full rounded-md px-2 py-1 text-left text-xs", s.id === section ? "bg-accent font-medium" : "hover:bg-accent")}
              onClick={() => setSection(s.id)}
            >
              {s.label}
            </button>
          ))}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-border px-4 py-2">
            <span className="text-sm font-medium">{current.label}</span>
            <button aria-label="close settings" className="text-muted-foreground hover:text-foreground" onClick={onClose}>
              &times;
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-4">
            {section === "appearance" ? <AppearanceSettings /> : null}
            {section === "connection" ? <ConnectionSettings /> : null}
            {section === "keybindings" ? <KeybindingsSettings /> : null}
            {section === "about" ? <AboutSettings /> : null}
          </div>
        </div>
      </div>
    </Modal>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/components/SettingsModal.test.tsx`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/SettingsModal.tsx packages/client/src/components/SettingsModal.test.tsx
git commit -m "feat(desktop): add sectioned SettingsModal"
```

---

## Task 7: Wire into sidebar + AppShell, remove ThemeControls from top bar

**Files:**
- Modify: `packages/client/src/components/WorkspaceSidebar.tsx`
- Modify: `packages/client/src/components/AppShell.tsx`
- Modify: `packages/client/src/components/ConnectionBar.tsx`
- Delete: `packages/client/src/components/ThemeControls.tsx`, `packages/client/src/components/ThemeControls.test.tsx`

- [ ] **Step 1: Confirm no remaining ThemeControls importers besides ConnectionBar**

Run: `git grep -n "ThemeControls" -- packages/client/src`
Expected: matches only in `ConnectionBar.tsx`, `ThemeControls.tsx`, `ThemeControls.test.tsx`. If any other file imports it, stop and add a migration step. (The scenario registry does NOT import it.)

- [ ] **Step 2: Restructure `WorkspaceSidebar` into a flex column with a pinned Settings footer**

In `WorkspaceSidebar.tsx`, change the component signature to accept an optional `onOpenSettings`:

```tsx
export function WorkspaceSidebar({
  onOpenSession,
  onOpenSettings,
  children,
}: {
  onOpenSession: (sessionId: string) => void;
  onOpenSettings?: () => void;
  children?: ReactNode;
}) {
```

Replace the single returned root `<div className="scrollbar-monaco w-72 shrink-0 overflow-y-auto border-r border-border bg-card p-2 text-sm"> ... </div>` with a flex column: an inner scroll wrapper holding the existing content, plus a pinned footer. The existing content (the workspace-selector row, `<AddProjectRow />`, the `visibleProjects.map(...)`, and `{children}`) is unchanged — only the wrapping elements change:

```tsx
  return (
    <div className="flex w-72 shrink-0 flex-col border-r border-border bg-card text-sm">
      <div className="scrollbar-monaco flex-1 overflow-y-auto p-2">
        <div className="flex items-center gap-2 px-1 pb-2">
          {/* ...existing workspace <select> and "+" button unchanged... */}
        </div>
        <AddProjectRow />
        {visibleProjects.map((project) => (
          /* ...existing ProjectBlock unchanged... */
        ))}
        {children}
      </div>
      <button
        type="button"
        aria-label="open settings"
        className="flex items-center gap-2 border-t border-border px-3 py-2 text-left text-xs hover:bg-accent"
        onClick={() => onOpenSettings?.()}
      >
        <span aria-hidden>⚙</span> Settings
      </button>
    </div>
  );
```

- [ ] **Step 3: Own modal state in `AppShell` and render `SettingsModal`**

In `AppShell.tsx`: add the import and state, pass `onOpenSettings`, and render the modal. Diff:

```tsx
import { ConnectionBar } from "./ConnectionBar.js";
import { WorkspaceSidebar } from "./WorkspaceSidebar.js";
import { SettingsModal } from "./SettingsModal.js";   // add
// ...
export function AppShell() {
  const controller = useController();
  const [dock, setDock] = useState<DockController | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);   // add
  // ...
  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <ConnectionBar />
      <div className="flex min-h-0 flex-1">
        <WorkspaceSidebar
          onOpenSession={(id) => controller.openSession(id)}
          onOpenSettings={() => setSettingsOpen(true)}        // add
        >
          {relayUser ? <MachineOverview /> : null}
        </WorkspaceSidebar>
        {session ? <Explorer session={session} dock={dock} /> : null}
        <div className="min-w-0 flex-1">
          <DockArea onReady={setDock} />
        </div>
      </div>
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />  {/* add */}
    </div>
  );
}
```

- [ ] **Step 4: Remove `ThemeControls` from `ConnectionBar`**

In `ConnectionBar.tsx`: delete the line `import { ThemeControls } from "./ThemeControls.js";` and delete the `<ThemeControls />` line inside the right-side controls `div`. Leave `RelayControls` and the Connect/Disconnect button in place.

- [ ] **Step 5: Delete the obsolete ThemeControls files**

```bash
git rm packages/client/src/components/ThemeControls.tsx packages/client/src/components/ThemeControls.test.tsx
```

- [ ] **Step 6: Typecheck and run the full unit suite**

Run: `npx tsc --noEmit && npx vitest run`
Expected: typecheck clean; all tests pass (no remaining reference to `ThemeControls`; `WorkspaceSidebar.test.tsx` still passes because `onOpenSettings` is optional).

- [ ] **Step 7: Commit**

```bash
git add packages/client/src/components/WorkspaceSidebar.tsx packages/client/src/components/AppShell.tsx packages/client/src/components/ConnectionBar.tsx
git commit -m "feat(desktop): launch settings from sidebar footer; drop inline theme controls"
```

---

## Task 8: Scenarios for the four sections

**Files:**
- Modify: `packages/client/src/scenarios/registry.tsx`

- [ ] **Step 1: Import `SettingsModal` and add four scenarios**

Add the import near the other component imports at the top of `registry.tsx`:

```tsx
import { SettingsModal } from "../components/SettingsModal.js";
```

Append these four entries to the end of the `SCENARIOS` array (before the closing `];`):

```tsx
  {
    id: "settings-appearance",
    title: "Settings — Appearance",
    description: "Settings modal open on Appearance (theme, mode, fonts, export).",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return renderComponent(store, controller, <SettingsModal open initialSection="appearance" onClose={() => {}} />);
    },
  },
  {
    id: "settings-connection",
    title: "Settings — Connection",
    description: "Settings modal open on Connection with relay-only toggle and transport.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      store.getState().setRelayUser(RELAY_USER);
      store.getState().setTransportMode({ mode: "relay", relayOnly: true });
      return renderComponent(store, controller, <SettingsModal open initialSection="connection" onClose={() => {}} />);
    },
  },
  {
    id: "settings-keybindings",
    title: "Settings — Keybindings",
    description: "Settings modal open on Keybindings with rebind rows.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return renderComponent(store, controller, <SettingsModal open initialSection="keybindings" onClose={() => {}} />);
    },
  },
  {
    id: "settings-about",
    title: "Settings — About",
    description: "Settings modal open on About (app name, version, connection summary).",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return renderComponent(store, controller, <SettingsModal open initialSection="about" onClose={() => {}} />);
    },
  },
```

- [ ] **Step 2: Run the scenario render test to confirm all scenarios mount**

Run: `npx vitest run src/App.test.tsx` and the scenario suite if present: `npx vitest run`
Expected: PASS — no scenario throws on render. (If a `scenarios.spec`-style vitest asserts a scenario count, it derives from `SCENARIO_IDS`, so it stays consistent automatically.)

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/scenarios/registry.tsx
git commit -m "test(desktop): add settings modal scenarios"
```

---

## Task 9: E2E interaction + screenshot verification

**Files:**
- Modify: `packages/client/e2e/interactions.spec.ts`

- [ ] **Step 1: Add an interaction test opening Settings from the sidebar footer**

Append to `packages/client/e2e/interactions.spec.ts`:

```ts
test("opens settings from the sidebar footer and changes theme mode", async ({ page }) => {
  await gotoScenario(page, "connected-empty");

  await page.getByRole("button", { name: "open settings" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();

  // switch to Connection and back to Appearance
  await page.getByRole("button", { name: "Connection" }).click();
  await expect(page.getByLabelText("daemon url")).toBeVisible();
  await page.getByRole("button", { name: "Appearance" }).click();

  // selecting Dark applies the .dark class to <html> via theme bootstrap
  await page.getByRole("button", { name: "dark", exact: true }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
});
```

- [ ] **Step 2: Run the e2e suite**

Run: `pnpm --filter @cadre/client test:e2e`
Expected: PASS, including the new test. (`connected-empty` renders the full `App`, so the sidebar footer + modal are wired through `AppShell`.)

- [ ] **Step 3: Capture and review screenshots**

Run: `pnpm --filter @cadre/client screenshots`
Then Read these PNGs in `packages/client/screenshots/` and confirm each renders correctly (modal centered, rail highlights the right section, controls present):
- `settings-appearance.png`
- `settings-connection.png`
- `settings-keybindings.png`
- `settings-about.png`

Also Read `connected-empty.png` to confirm the `⚙ Settings` footer appears pinned at the bottom of the sidebar and the top `ConnectionBar` no longer shows the inline theme/font selects.

- [ ] **Step 4: Commit**

```bash
git add packages/client/e2e/interactions.spec.ts
git commit -m "test(desktop): e2e for opening settings and switching theme mode"
```

---

## Final verification

- [ ] Run full client checks: `cd packages/client && npx tsc --noEmit && npx vitest run && pnpm --filter @cadre/client test:e2e`
- [ ] Confirm screenshots reviewed (Task 9 Step 3).
- [ ] No `ThemeControls` references remain: `git grep -n ThemeControls -- packages/client/src` returns nothing.
```

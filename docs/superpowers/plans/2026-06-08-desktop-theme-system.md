# Desktop Theme System Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the `@cadre/client` desktop GUI a serializable, runtime-switchable theme system (themes as JSON token files), shipping the three brainstormed aesthetic directions as built-in themes, on a shadcn/ui + Tailwind foundation.

**Architecture:** Phase 1 adds Tailwind + the shadcn variable convention and ports the five existing components to CSS-variable styling. Phase 2 adds a small, headless-testable theme layer (`schema` → `resolve` → `apply` → `load`) that drives shadcn-canonical CSS variables at runtime from JSON, plus a store slice, bootstrap wiring, a settings UI, and Tauri filesystem loading of user themes.

**Tech Stack:** React 18 + TypeScript + Vite + Zustand (existing); Tailwind CSS v3 + `clsx`/`tailwind-merge` (`cn`) + shadcn variable convention; Zod (existing, via `@cadre/protocol`); `@fontsource/*` self-hosted fonts; `@tauri-apps/plugin-fs` + `@tauri-apps/api` for disk loading; Vitest + React Testing Library (existing).

**Spec:** `docs/superpowers/specs/2026-06-08-desktop-theme-system-design.md`

---

## File Structure

**Phase 1 — foundation (new):**
- `packages/client/tailwind.config.js` — Tailwind config; maps utilities to CSS vars.
- `packages/client/postcss.config.js` — PostCSS (tailwind + autoprefixer).
- `packages/client/components.json` — shadcn config so `npx shadcn add <x>` works later.
- `packages/client/src/lib/utils.ts` — `cn()` class merge helper.

**Phase 1 — foundation (modified):**
- `packages/client/package.json` — add devDeps (tailwind toolchain) + deps (`clsx`, `tailwind-merge`).
- `packages/client/vite.config.ts` — add `@/` → `src` alias.
- `packages/client/tsconfig.json` — add `baseUrl` + `@/*` path.
- `packages/client/src/styles.css` — replaced with Tailwind layers + default CSS-var theme.
- `packages/client/src/App.tsx`, `src/components/*.tsx` — ported to Tailwind/vars (behavior + text unchanged).

**Phase 2 — theme layer (new), all under `packages/client/src/theme/`:**
- `schema.ts` — Zod `ThemeSchema`, `Theme`/`ThemePalette` types, `decodeTheme`/`safeDecodeTheme`.
- `resolve.ts` — pure `(theme, mode) → Record<string,string>` of shadcn-canonical CSS vars.
- `apply.ts` — DOM glue: write vars + `data-mode` + `.dark` class.
- `load.ts` — `ThemeFileReader` interface, `loadUserThemes`, `mergeThemes` (built-in wins).
- `tauriThemes.ts` — `tauriThemeReader`, `exportTheme`, `isTauri` (the only Tauri-coupled file).
- `bootstrap.ts` — `effectiveMode`, `startThemeBootstrap` (subscribe + matchMedia → apply).
- `builtins/quiet-editorial.json`, `builtins/technical-precision.json`, `builtins/warm-refined.json`
- `builtins/index.ts` — imports the three JSON, validates, exports `BUILTIN_THEMES: Theme[]`.
- `index.ts` — barrel.

**Phase 2 — integration (modified):**
- `packages/client/src/store/store.ts` — add `themeId`/`themeMode`/`availableThemes` + setters + persistence.
- `packages/client/src/components/ThemeControls.tsx` (new) — picker + mode toggle + export.
- `packages/client/src/components/ConnectionBar.tsx` — mount `<ThemeControls/>`.
- `packages/client/src/main.tsx` — import fonts, load themes, start bootstrap.
- `packages/client/src-tauri/Cargo.toml` — add `tauri-plugin-fs`.
- `packages/client/src-tauri/src/main.rs` — register the fs plugin.
- `packages/client/src-tauri/gen/schemas/capabilities.json` (or a capability file) — grant fs read/write on the themes dir.

---

# Phase 1 — shadcn + Tailwind foundation

### Task 1: Install Tailwind toolchain, path alias, and `cn` helper

**Files:**
- Modify: `packages/client/package.json`
- Modify: `packages/client/vite.config.ts`
- Modify: `packages/client/tsconfig.json`
- Create: `packages/client/postcss.config.js`
- Create: `packages/client/tailwind.config.js`
- Create: `packages/client/components.json`
- Create: `packages/client/src/lib/utils.ts`

- [ ] **Step 1: Add dependencies**

Run (from repo root):
```bash
pnpm --filter @cadre/client add clsx tailwind-merge
pnpm --filter @cadre/client add -D tailwindcss@^3.4.0 postcss@^8.4.0 autoprefixer@^10.4.0
```
Expected: `package.json` gains `clsx` + `tailwind-merge` under `dependencies` and the three under `devDependencies`.

- [ ] **Step 2: Create `postcss.config.js`**

```js
export default {
  plugins: {
    tailwindcss: {},
    autoprefixer: {},
  },
};
```

- [ ] **Step 3: Create `tailwind.config.js`**

```js
/** @type {import('tailwindcss').Config} */
export default {
  darkMode: ["class"],
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        background: "var(--background)",
        foreground: "var(--foreground)",
        card: { DEFAULT: "var(--card)", foreground: "var(--card-foreground)" },
        popover: { DEFAULT: "var(--popover)", foreground: "var(--popover-foreground)" },
        primary: { DEFAULT: "var(--primary)", foreground: "var(--primary-foreground)" },
        secondary: { DEFAULT: "var(--secondary)", foreground: "var(--secondary-foreground)" },
        muted: { DEFAULT: "var(--muted)", foreground: "var(--muted-foreground)" },
        accent: { DEFAULT: "var(--accent)", foreground: "var(--accent-foreground)" },
        destructive: { DEFAULT: "var(--destructive)", foreground: "var(--destructive-foreground)" },
        border: "var(--border)",
        input: "var(--input)",
        ring: "var(--ring)",
        ok: "var(--color-ok)",
        warn: "var(--color-warn)",
      },
      borderRadius: { lg: "var(--radius-lg)", md: "var(--radius)", sm: "var(--radius-sm)" },
      fontFamily: { display: "var(--font-display)", sans: "var(--font-body)", mono: "var(--font-mono)" },
      height: { control: "var(--control-h)" },
    },
  },
  plugins: [],
};
```

> Note: colors map to **full-value** CSS vars (`var(--primary)`), not `hsl(var(--primary))`. This matches the spec's "full color values" decision. Components added later via `npx shadcn add` assume `hsl(var(...))`; when adding one, drop the `hsl(...)` wrapper (or wrap your token in it) — documented trade-off, no action now.

- [ ] **Step 4: Create `components.json`**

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
    "cssVariables": true
  },
  "aliases": { "components": "@/components", "utils": "@/lib/utils" }
}
```

- [ ] **Step 5: Create `src/lib/utils.ts`**

```ts
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
```

- [ ] **Step 6: Add `@/` alias to `vite.config.ts`**

Replace the file with:
```ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: { port: 3000, strictPort: true },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./vitest.setup.ts"],
    environmentMatchGlobs: [["**/e2e.test.ts", "node"]],
  },
});
```

- [ ] **Step 7: Add path mapping to `tsconfig.json`**

Replace `compilerOptions` so it includes `baseUrl` + `paths` (keep existing keys):
```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "jsx": "react-jsx",
    "types": ["vitest/globals", "node"],
    "noEmit": true,
    "moduleResolution": "Bundler",
    "baseUrl": ".",
    "paths": { "@/*": ["src/*"] }
  },
  "include": ["src"]
}
```

- [ ] **Step 8: Verify typecheck passes**

Run: `pnpm --filter @cadre/client typecheck`
Expected: PASS (no errors; `cn` and configs compile).

- [ ] **Step 9: Commit**

```bash
git add packages/client/package.json packages/client/pnpm-lock.yaml packages/client/postcss.config.js packages/client/tailwind.config.js packages/client/components.json packages/client/src/lib/utils.ts packages/client/vite.config.ts packages/client/tsconfig.json
git commit -m "build(desktop): add tailwind + shadcn foundation and @/ alias"
```
> If the lockfile lives at repo root, `git add pnpm-lock.yaml` there instead.

---

### Task 2: Replace `styles.css` with Tailwind layers + default theme vars

**Files:**
- Modify: `packages/client/src/styles.css`

- [ ] **Step 1: Overwrite `src/styles.css`**

```css
@tailwind base;
@tailwind components;
@tailwind utilities;

/* Default theme variables for first paint and non-Tauri/browser dev.
   The theme layer (resolve.ts + apply.ts) overrides these at runtime. */
@layer base {
  :root {
    --font-display: ui-sans-serif, system-ui, sans-serif;
    --font-body: ui-sans-serif, system-ui, sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, monospace;
    --radius: 0.5rem;
    --radius-sm: calc(var(--radius) - 4px);
    --radius-lg: calc(var(--radius) + 4px);
    --control-h: 2.25rem;
    --row-py: 0.45rem;

    --background: #ffffff; --foreground: #17171c;
    --card: #f7f7f8; --card-foreground: #17171c;
    --popover: #f7f7f8; --popover-foreground: #17171c;
    --primary: #4f6bff; --primary-foreground: #ffffff;
    --secondary: #f7f7f8; --secondary-foreground: #17171c;
    --muted: #f7f7f8; --muted-foreground: #70707c;
    --accent: #f0f0f3; --accent-foreground: #17171c;
    --destructive: #c0362c; --destructive-foreground: #ffffff;
    --border: #e7e7ec; --input: #e7e7ec; --ring: #4f6bff;
    --color-ok: #1a8f5a; --color-warn: #9a6a12;
  }

  .dark {
    --background: #0e0e12; --foreground: #ededf3;
    --card: #16161c; --card-foreground: #ededf3;
    --popover: #16161c; --popover-foreground: #ededf3;
    --primary: #6d7cff; --primary-foreground: #ffffff;
    --secondary: #16161c; --secondary-foreground: #ededf3;
    --muted: #16161c; --muted-foreground: #8a8a97;
    --accent: #1e1e26; --accent-foreground: #ededf3;
    --destructive: #ef6a5e; --destructive-foreground: #ffffff;
    --border: #26262f; --input: #26262f; --ring: #6d7cff;
    --color-ok: #3ecb8a; --color-warn: #e0a84a;
  }

  html, body, #root { height: 100%; }
  body {
    margin: 0;
    background: var(--background);
    color: var(--foreground);
    font-family: var(--font-body);
  }
}
```

- [ ] **Step 2: Verify the existing suite still passes**

Run: `pnpm --filter @cadre/client test`
Expected: PASS (CSS changes don't affect behavior-based tests).

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/styles.css
git commit -m "style(desktop): replace stylesheet with tailwind layers and theme vars"
```

---

### Task 3: Port the five components + App to Tailwind utilities

> Behavior and all user-visible text/placeholders are unchanged — only `className`s (and a couple of inline `color-mix` styles) change — so the existing `App.test.tsx` and `components.test.tsx` keep passing.

**Files:**
- Modify: `packages/client/src/App.tsx`
- Modify: `packages/client/src/components/ConnectionBar.tsx`
- Modify: `packages/client/src/components/SessionSidebar.tsx`
- Modify: `packages/client/src/components/TranscriptView.tsx`
- Modify: `packages/client/src/components/PermissionPrompt.tsx`
- Modify: `packages/client/src/components/MessageInput.tsx`

- [ ] **Step 1: Port `App.tsx`** (only the JSX wrapper classNames + ended-note class change)

```tsx
import { ConnectionBar } from "./components/ConnectionBar.js";
import { SessionSidebar } from "./components/SessionSidebar.js";
import { TranscriptView } from "./components/TranscriptView.js";
import { PermissionPrompt } from "./components/PermissionPrompt.js";
import { MessageInput } from "./components/MessageInput.js";
import { useController, useSessionState } from "./react/context.js";

export function App() {
  const controller = useController();
  const active = useSessionState((s) => s.activeSessionId);
  const events = useSessionState((s) => (s.activeSessionId ? s.transcripts.get(s.activeSessionId) : undefined)) ?? [];
  const status = useSessionState((s) =>
    s.activeSessionId ? s.sessions.get(s.activeSessionId)?.status : undefined,
  );

  const pending = events.find((e) => e.event.kind === "permission_request");
  const pendingData = (pending?.event.data ?? {}) as { requestId?: string; tool?: string };

  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <ConnectionBar />
      <div className="flex min-h-0 flex-1">
        <SessionSidebar />
        <main className="flex min-w-0 flex-1 flex-col">
          <TranscriptView events={events} />
          {active && pending?.event.kind === "permission_request" ? (
            status === "running" ? (
              <PermissionPrompt
                requestId={String(pendingData.requestId ?? "")}
                tool={String(pendingData.tool ?? "tool")}
                onDecide={(rid, decision) => controller.decide(active, rid, decision)}
              />
            ) : (
              <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
                Session ended — decision no longer applicable.
              </div>
            )
          ) : null}
          <MessageInput
            disabled={!active || status !== "running"}
            onSend={(text) => active && controller.sendInput(active, text)}
          />
        </main>
      </div>
    </div>
  );
}
```

- [ ] **Step 2: Port `ConnectionBar.tsx`**

```tsx
import { useController, useSessionState } from "../react/context.js";

const DOT: Record<string, string> = {
  connected: "text-ok",
  connecting: "text-warn",
  reconnecting: "text-warn",
  error: "text-destructive",
  disconnected: "text-muted-foreground",
};

export function ConnectionBar() {
  const controller = useController();
  const connection = useSessionState((s) => s.connection);
  const error = useSessionState((s) => s.connectionError);
  const url = useSessionState((s) => s.daemonUrl);

  return (
    <div className="flex items-center gap-2 border-b border-border bg-card px-3 py-2">
      <span className={`text-[10px] ${DOT[connection] ?? "text-muted-foreground"}`}>●</span>
      <span className="font-mono text-xs text-muted-foreground">{url}</span>
      <div className="ml-auto flex items-center gap-2">
        {connection === "connected" ? (
          <button
            className="rounded-md border border-border px-3 py-1 text-sm hover:bg-accent"
            onClick={() => void controller.disconnect()}
          >
            Disconnect
          </button>
        ) : (
          <button
            className="rounded-md bg-primary px-3 py-1 text-sm text-primary-foreground hover:opacity-90"
            onClick={() => void controller.connect()}
          >
            Connect
          </button>
        )}
        {error ? <span className="text-xs text-destructive">{error}</span> : null}
      </div>
    </div>
  );
}
```

- [ ] **Step 3: Port `SessionSidebar.tsx`**

```tsx
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";

const STATUS: Record<string, string> = {
  running: "text-ok",
  ended: "text-muted-foreground",
  error: "text-destructive",
};

export function SessionSidebar() {
  const controller = useController();
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const active = useSessionState((s) => s.activeSessionId);

  return (
    <div className="w-56 shrink-0 overflow-y-auto border-r border-border bg-card p-2">
      <div className="flex gap-2 px-1 pb-2">
        <button className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent" onClick={() => controller.spawn("claude", ".")}>+ claude</button>
        <button className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent" onClick={() => controller.spawn("codex", ".")}>+ codex</button>
      </div>
      <ul className="space-y-0.5">
        {sessions.map((s) => (
          <li
            key={s.sessionId}
            className={cn(
              "flex cursor-pointer items-start gap-2 rounded-md px-2 text-sm",
              s.sessionId === active && "bg-accent",
            )}
            style={{ paddingTop: "var(--row-py)", paddingBottom: "var(--row-py)" }}
            onClick={() => controller.openSession(s.sessionId)}
          >
            <span className={cn("mt-1 text-[8px]", STATUS[s.status] ?? "text-muted-foreground")}>●</span>
            <span>
              <span className="font-medium">{s.vendor}</span>{" "}
              <span className="text-muted-foreground">· {s.cwd}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
```

- [ ] **Step 4: Port `TranscriptView.tsx`** (keep `lineFor` exactly; only wrapper/line classes change)

```tsx
import type { SessionEventMsg } from "@cadre/protocol";

function lineFor(event: SessionEventMsg): string {
  const { kind, data } = event.event;
  const d = (data ?? {}) as Record<string, unknown>;
  switch (kind) {
    case "assistant_text":
      return String(d.text ?? "");
    case "tool_call":
      return `⚙ ${String(d.name ?? "tool")}`;
    case "tool_result":
      return `✓ ${String(d.toolCallId ?? "result")}`;
    case "status":
      return `· ${String(d.phase ?? "status")}`;
    case "error":
      return `✖ ${String(d.message ?? "error")}`;
    case "transcript_line":
      return String(d.text ?? "");
    default:
      return kind;
  }
}

const KIND: Record<string, string> = {
  error: "text-destructive",
  status: "text-muted-foreground",
  tool_call: "text-muted-foreground",
  tool_result: "text-ok",
};

export function TranscriptView({ events }: { events: SessionEventMsg[] }) {
  return (
    <div className="flex-1 overflow-y-auto whitespace-pre-wrap p-3 font-mono text-sm leading-relaxed">
      {events.map((e) => (
        <div key={e.seq} className={KIND[e.event.kind] ?? "text-foreground"}>
          {lineFor(e)}
        </div>
      ))}
    </div>
  );
}
```

- [ ] **Step 5: Port `PermissionPrompt.tsx`** (keep "Allow"/"Deny"/"Permission requested" text)

```tsx
export function PermissionPrompt({
  requestId,
  tool,
  onDecide,
}: {
  requestId: string;
  tool: string;
  onDecide: (requestId: string, decision: "allow" | "deny") => void;
}) {
  return (
    <div
      className="m-2 flex items-center gap-2 rounded-md px-3 py-2 text-sm"
      style={{
        backgroundColor: "color-mix(in srgb, var(--color-warn) 12%, transparent)",
        border: "1px solid color-mix(in srgb, var(--color-warn) 35%, var(--border))",
      }}
    >
      <span>Permission requested: {tool}</span>
      <span className="ml-auto flex gap-2">
        <button className="rounded-md bg-primary px-3 py-1 text-primary-foreground hover:opacity-90" onClick={() => onDecide(requestId, "allow")}>Allow</button>
        <button className="rounded-md border border-border px-3 py-1 hover:bg-accent" onClick={() => onDecide(requestId, "deny")}>Deny</button>
      </span>
    </div>
  );
}
```

- [ ] **Step 6: Port `MessageInput.tsx`** (keep placeholder "Type a message…")

```tsx
import { useState } from "react";

export function MessageInput({ onSend, disabled }: { onSend: (text: string) => void; disabled: boolean }) {
  const [text, setText] = useState("");
  return (
    <form
      className="p-2"
      onSubmit={(e) => {
        e.preventDefault();
        const trimmed = text.trim();
        if (!trimmed) return;
        onSend(trimmed);
        setText("");
      }}
    >
      <input
        className="w-full rounded-md border border-border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
        style={{ height: "var(--control-h)" }}
        placeholder="Type a message…"
        value={text}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
      />
    </form>
  );
}
```

- [ ] **Step 7: Run the full client suite**

Run: `pnpm --filter @cadre/client test`
Expected: PASS — `App.test.tsx` ("Connect" present; "decision no longer applicable" present; no "Allow") and `components.test.tsx` (text "hello world", /Bash/, "Allow"/"Deny", placeholder "Type a message…") all still match.

- [ ] **Step 8: Commit**

```bash
git add packages/client/src/App.tsx packages/client/src/components/ConnectionBar.tsx packages/client/src/components/SessionSidebar.tsx packages/client/src/components/TranscriptView.tsx packages/client/src/components/PermissionPrompt.tsx packages/client/src/components/MessageInput.tsx
git commit -m "refactor(desktop): port components to tailwind + css-variable styling"
```

---

# Phase 2 — Theme system

### Task 4: Theme schema

**Files:**
- Create: `packages/client/src/theme/schema.ts`
- Test: `packages/client/src/theme/schema.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { ThemeSchema, decodeTheme, safeDecodeTheme } from "./schema.js";

const VALID = {
  id: "test-theme",
  name: "Test Theme",
  fonts: { display: "Fraunces", body: "Hanken Grotesk", mono: "JetBrains Mono" },
  radius: "0.5rem",
  density: "comfortable",
  light: { bg: "#fff", surface: "#eee", fg: "#111", muted: "#777", border: "#ddd", accent: "#55f", accentFg: "#fff", ok: "#0a0", warn: "#a60", err: "#c00" },
  dark: { bg: "#111", surface: "#222", fg: "#eee", muted: "#999", border: "#333", accent: "#77f", accentFg: "#fff", ok: "#3c8", warn: "#ea4", err: "#e66" },
};

describe("ThemeSchema", () => {
  it("round-trips a valid theme", () => {
    expect(ThemeSchema.parse(VALID)).toEqual(VALID);
    expect(decodeTheme(VALID)).toEqual(VALID);
  });

  it("rejects a bad id", () => {
    expect(safeDecodeTheme({ ...VALID, id: "Bad ID!" }).success).toBe(false);
  });

  it("rejects an invalid density", () => {
    expect(safeDecodeTheme({ ...VALID, density: "huge" }).success).toBe(false);
  });

  it("rejects a palette missing a key", () => {
    const { accent, ...rest } = VALID.light;
    expect(safeDecodeTheme({ ...VALID, light: rest }).success).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- schema`
Expected: FAIL with "Cannot find module './schema.js'".

- [ ] **Step 3: Implement `schema.ts`**

```ts
import { z } from "zod";

const Color = z.string().min(1); // hex or oklch(...); kept permissive on purpose

const Palette = z.object({
  bg: Color,
  surface: Color,
  fg: Color,
  muted: Color,
  border: Color,
  accent: Color,
  accentFg: Color,
  ok: Color,
  warn: Color,
  err: Color,
});

export const ThemeSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, "id must be kebab-case ([a-z0-9-])"),
  name: z.string().min(1),
  author: z.string().optional(),
  fonts: z.object({
    display: z.string().min(1),
    body: z.string().min(1),
    mono: z.string().min(1),
  }),
  radius: z.string().min(1),
  density: z.enum(["compact", "comfortable", "spacious"]),
  light: Palette,
  dark: Palette,
});

export type Theme = z.infer<typeof ThemeSchema>;
export type ThemePalette = z.infer<typeof Palette>;
export type ThemeMode = "light" | "dark" | "system";

export function decodeTheme(input: unknown): Theme {
  return ThemeSchema.parse(input);
}

export function safeDecodeTheme(input: unknown): z.SafeParseReturnType<unknown, Theme> {
  return ThemeSchema.safeParse(input);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test -- schema`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/theme/schema.ts packages/client/src/theme/schema.test.ts
git commit -m "feat(desktop): add theme JSON schema and decoders"
```

---

### Task 5: Resolve a theme to CSS variables

**Files:**
- Create: `packages/client/src/theme/resolve.ts`
- Test: `packages/client/src/theme/resolve.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { resolveTheme } from "./resolve.js";
import type { Theme } from "./schema.js";

const THEME: Theme = {
  id: "t",
  name: "T",
  fonts: { display: "Fraunces", body: "Hanken Grotesk", mono: "JetBrains Mono" },
  radius: "0.7rem",
  density: "compact",
  light: { bg: "#fff", surface: "#eee", fg: "#111", muted: "#777", border: "#ddd", accent: "#55f", accentFg: "#fef", ok: "#0a0", warn: "#a60", err: "#c00" },
  dark: { bg: "#111", surface: "#222", fg: "#eee", muted: "#999", border: "#333", accent: "#77f", accentFg: "#fef", ok: "#3c8", warn: "#ea4", err: "#e66" },
};

describe("resolveTheme", () => {
  it("maps the dark palette to shadcn-canonical vars", () => {
    const v = resolveTheme(THEME, "dark");
    expect(v["--background"]).toBe("#111");
    expect(v["--foreground"]).toBe("#eee");
    expect(v["--card"]).toBe("#222");
    expect(v["--primary"]).toBe("#77f");
    expect(v["--primary-foreground"]).toBe("#fef");
    expect(v["--muted-foreground"]).toBe("#999");
    expect(v["--border"]).toBe("#333");
    expect(v["--input"]).toBe("#333");
    expect(v["--ring"]).toBe("#77f");
    expect(v["--destructive"]).toBe("#e66");
    expect(v["--color-ok"]).toBe("#3c8");
    expect(v["--color-warn"]).toBe("#ea4");
  });

  it("emits fonts and radius", () => {
    const v = resolveTheme(THEME, "light");
    expect(v["--font-display"]).toBe("Fraunces");
    expect(v["--font-body"]).toBe("Hanken Grotesk");
    expect(v["--font-mono"]).toBe("JetBrains Mono");
    expect(v["--radius"]).toBe("0.7rem");
  });

  it("maps density to control height + row padding", () => {
    expect(resolveTheme(THEME, "light")["--control-h"]).toBe("1.9rem"); // compact
    expect(resolveTheme({ ...THEME, density: "spacious" }, "light")["--control-h"]).toBe("2.6rem");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- resolve`
Expected: FAIL with "Cannot find module './resolve.js'".

- [ ] **Step 3: Implement `resolve.ts`**

```ts
import type { Theme, ThemePalette } from "./schema.js";

export type Mode = "light" | "dark";

const DENSITY: Record<Theme["density"], { controlH: string; rowPy: string }> = {
  compact: { controlH: "1.9rem", rowPy: "0.3rem" },
  comfortable: { controlH: "2.25rem", rowPy: "0.45rem" },
  spacious: { controlH: "2.6rem", rowPy: "0.6rem" },
};

export function resolveTheme(theme: Theme, mode: Mode): Record<string, string> {
  const p: ThemePalette = theme[mode];
  const d = DENSITY[theme.density];
  return {
    "--font-display": theme.fonts.display,
    "--font-body": theme.fonts.body,
    "--font-mono": theme.fonts.mono,
    "--radius": theme.radius,
    "--control-h": d.controlH,
    "--row-py": d.rowPy,

    "--background": p.bg,
    "--foreground": p.fg,
    "--card": p.surface,
    "--card-foreground": p.fg,
    "--popover": p.surface,
    "--popover-foreground": p.fg,
    "--primary": p.accent,
    "--primary-foreground": p.accentFg,
    "--secondary": p.surface,
    "--secondary-foreground": p.fg,
    "--muted": p.surface,
    "--muted-foreground": p.muted,
    "--accent": p.surface,
    "--accent-foreground": p.fg,
    "--destructive": p.err,
    "--destructive-foreground": p.accentFg,
    "--border": p.border,
    "--input": p.border,
    "--ring": p.accent,

    "--color-ok": p.ok,
    "--color-warn": p.warn,
  };
}
```

> `--radius-sm`/`--radius-lg` are derived from `--radius` in `styles.css`, so `resolve` only emits the base `--radius`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test -- resolve`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/theme/resolve.ts packages/client/src/theme/resolve.test.ts
git commit -m "feat(desktop): resolve themes to shadcn css variables"
```

---

### Task 6: Built-in themes

**Files:**
- Create: `packages/client/src/theme/builtins/quiet-editorial.json`
- Create: `packages/client/src/theme/builtins/technical-precision.json`
- Create: `packages/client/src/theme/builtins/warm-refined.json`
- Create: `packages/client/src/theme/builtins/index.ts`
- Test: `packages/client/src/theme/builtins/builtins.test.ts`

- [ ] **Step 1: Create `quiet-editorial.json`**

```json
{
  "id": "quiet-editorial",
  "name": "Quiet Editorial",
  "author": "cadre",
  "fonts": { "display": "Fraunces", "body": "Hanken Grotesk", "mono": "JetBrains Mono" },
  "radius": "0.7rem",
  "density": "comfortable",
  "light": { "bg": "#ffffff", "surface": "#f7f7f8", "fg": "#17171c", "muted": "#70707c", "border": "#e7e7ec", "accent": "#5b5bd6", "accentFg": "#ffffff", "ok": "#1a8f5a", "warn": "#9a6a12", "err": "#c0362c" },
  "dark": { "bg": "#0e0e12", "surface": "#16161c", "fg": "#ededf3", "muted": "#8a8a97", "border": "#26262f", "accent": "#6d7cff", "accentFg": "#ffffff", "ok": "#3ecb8a", "warn": "#e0a84a", "err": "#ef6a5e" }
}
```

- [ ] **Step 2: Create `technical-precision.json`**

```json
{
  "id": "technical-precision",
  "name": "Technical Precision",
  "author": "cadre",
  "fonts": { "display": "Schibsted Grotesk", "body": "Schibsted Grotesk", "mono": "JetBrains Mono" },
  "radius": "0.375rem",
  "density": "compact",
  "light": { "bg": "#ffffff", "surface": "#f7f7f8", "fg": "#17171c", "muted": "#70707c", "border": "#e7e7ec", "accent": "#4f6bff", "accentFg": "#ffffff", "ok": "#1a8f5a", "warn": "#9a6a12", "err": "#c0362c" },
  "dark": { "bg": "#0a0c11", "surface": "#12141b", "fg": "#ededf3", "muted": "#8a8a97", "border": "#212531", "accent": "#4f6bff", "accentFg": "#ffffff", "ok": "#3ecb8a", "warn": "#e0a84a", "err": "#ef6a5e" }
}
```

- [ ] **Step 3: Create `warm-refined.json`**

```json
{
  "id": "warm-refined",
  "name": "Warm Refined",
  "author": "cadre",
  "fonts": { "display": "Instrument Serif", "body": "Figtree", "mono": "JetBrains Mono" },
  "radius": "0.8rem",
  "density": "comfortable",
  "light": { "bg": "#fbf9f6", "surface": "#f3efe8", "fg": "#241f1a", "muted": "#7c7064", "border": "#e8e1d6", "accent": "#c2683f", "accentFg": "#ffffff", "ok": "#1a8f5a", "warn": "#9a6a12", "err": "#c0362c" },
  "dark": { "bg": "#15120f", "surface": "#1f1a15", "fg": "#f1ece4", "muted": "#9b9081", "border": "#2d2822", "accent": "#c2683f", "accentFg": "#ffffff", "ok": "#3ecb8a", "warn": "#e0a84a", "err": "#ef6a5e" }
}
```

- [ ] **Step 4: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { BUILTIN_THEMES } from "./index.js";
import { ThemeSchema } from "../schema.js";
import { resolveTheme } from "../resolve.js";

describe("BUILTIN_THEMES", () => {
  it("contains the three directions with unique ids", () => {
    const ids = BUILTIN_THEMES.map((t) => t.id);
    expect(ids).toEqual(["quiet-editorial", "technical-precision", "warm-refined"]);
    expect(new Set(ids).size).toBe(3);
  });

  it("all validate against ThemeSchema", () => {
    for (const t of BUILTIN_THEMES) expect(ThemeSchema.safeParse(t).success).toBe(true);
  });

  it("all resolve in both modes without throwing", () => {
    for (const t of BUILTIN_THEMES) {
      expect(resolveTheme(t, "light")["--background"]).toBeTruthy();
      expect(resolveTheme(t, "dark")["--background"]).toBeTruthy();
    }
  });
});
```

- [ ] **Step 5: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- builtins`
Expected: FAIL with "Cannot find module './index.js'".

- [ ] **Step 6: Implement `builtins/index.ts`**

```ts
import { decodeTheme, type Theme } from "../schema.js";
import quietEditorial from "./quiet-editorial.json" with { type: "json" };
import technicalPrecision from "./technical-precision.json" with { type: "json" };
import warmRefined from "./warm-refined.json" with { type: "json" };

// decodeTheme throws at module load if a built-in is malformed — a fast, loud failure.
export const BUILTIN_THEMES: Theme[] = [
  decodeTheme(quietEditorial),
  decodeTheme(technicalPrecision),
  decodeTheme(warmRefined),
];
```

> If the `with { type: "json" }` import assertion trips the TS/Vite config, fall back to `import x from "./x.json"` (Vite resolves JSON by default; `resolveJsonModule` is on via the base tsconfig). Verify with the typecheck step.

- [ ] **Step 7: Run test + typecheck**

Run: `pnpm --filter @cadre/client test -- builtins && pnpm --filter @cadre/client typecheck`
Expected: PASS (3 tests; typecheck clean).

- [ ] **Step 8: Commit**

```bash
git add packages/client/src/theme/builtins
git commit -m "feat(desktop): add three built-in themes"
```

---

### Task 7: Apply variables to the DOM

**Files:**
- Create: `packages/client/src/theme/apply.ts`
- Test: `packages/client/src/theme/apply.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { applyTheme } from "./apply.js";

describe("applyTheme", () => {
  it("writes vars, data-mode, and toggles .dark", () => {
    const root = document.createElement("div");
    applyTheme({ "--background": "#123", "--primary": "#abc" }, "dark", root);
    expect(root.style.getPropertyValue("--background")).toBe("#123");
    expect(root.style.getPropertyValue("--primary")).toBe("#abc");
    expect(root.dataset.mode).toBe("dark");
    expect(root.classList.contains("dark")).toBe(true);

    applyTheme({ "--background": "#fff" }, "light", root);
    expect(root.dataset.mode).toBe("light");
    expect(root.classList.contains("dark")).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- apply`
Expected: FAIL with "Cannot find module './apply.js'".

- [ ] **Step 3: Implement `apply.ts`**

```ts
import type { Mode } from "./resolve.js";

export function applyTheme(
  vars: Record<string, string>,
  mode: Mode,
  root: HTMLElement = document.documentElement,
): void {
  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value);
  }
  root.dataset.mode = mode;
  root.classList.toggle("dark", mode === "dark");
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test -- apply`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/theme/apply.ts packages/client/src/theme/apply.test.ts
git commit -m "feat(desktop): apply resolved theme vars to the dom"
```

---

### Task 8: Load + merge user themes (headless, DI'd reader)

**Files:**
- Create: `packages/client/src/theme/load.ts`
- Test: `packages/client/src/theme/load.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect, vi } from "vitest";
import { loadUserThemes, mergeThemes, type ThemeFileReader } from "./load.js";
import type { Theme } from "./schema.js";

const valid = {
  id: "user-one",
  name: "User One",
  fonts: { display: "X", body: "Y", mono: "Z" },
  radius: "0.5rem",
  density: "comfortable",
  light: { bg: "#fff", surface: "#eee", fg: "#111", muted: "#777", border: "#ddd", accent: "#55f", accentFg: "#fff", ok: "#0a0", warn: "#a60", err: "#c00" },
  dark: { bg: "#111", surface: "#222", fg: "#eee", muted: "#999", border: "#333", accent: "#77f", accentFg: "#fff", ok: "#3c8", warn: "#ea4", err: "#e66" },
};

function reader(files: { name: string; contents: string }[]): ThemeFileReader {
  return { listJsonFiles: async () => files };
}

describe("loadUserThemes", () => {
  it("keeps valid themes and skips invalid ones with a warning", async () => {
    const warn = vi.fn();
    const out = await loadUserThemes(
      reader([
        { name: "ok.json", contents: JSON.stringify(valid) },
        { name: "bad-json.json", contents: "{ not json" },
        { name: "bad-shape.json", contents: JSON.stringify({ id: "x" }) },
      ]),
      warn,
    );
    expect(out.map((t) => t.id)).toEqual(["user-one"]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("returns [] when the reader throws (non-Tauri/browser)", async () => {
    const out = await loadUserThemes({ listJsonFiles: async () => { throw new Error("no fs"); } });
    expect(out).toEqual([]);
  });
});

describe("mergeThemes", () => {
  it("lets built-ins win id collisions", () => {
    const builtin = { ...(valid as Theme), id: "dup", name: "Built" };
    const user = { ...(valid as Theme), id: "dup", name: "User" };
    const merged = mergeThemes([builtin], [user, { ...(valid as Theme), id: "fresh" }]);
    expect(merged.map((t) => t.id)).toEqual(["dup", "fresh"]);
    expect(merged.find((t) => t.id === "dup")?.name).toBe("Built");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- load`
Expected: FAIL with "Cannot find module './load.js'".

- [ ] **Step 3: Implement `load.ts`**

```ts
import { safeDecodeTheme, type Theme } from "./schema.js";

export interface ThemeFileReader {
  /** Returns each *.json theme file's name + raw contents. Throws if no filesystem is available. */
  listJsonFiles(): Promise<{ name: string; contents: string }[]>;
}

export async function loadUserThemes(
  reader: ThemeFileReader,
  onWarn: (message: string) => void = () => {},
): Promise<Theme[]> {
  let files: { name: string; contents: string }[];
  try {
    files = await reader.listJsonFiles();
  } catch {
    return []; // no filesystem (browser/dev/headless) — built-ins only
  }

  const out: Theme[] = [];
  for (const file of files) {
    let json: unknown;
    try {
      json = JSON.parse(file.contents);
    } catch {
      onWarn(`Theme "${file.name}": invalid JSON, skipped`);
      continue;
    }
    const result = safeDecodeTheme(json);
    if (!result.success) {
      onWarn(`Theme "${file.name}": ${result.error.issues[0]?.message ?? "invalid shape"}, skipped`);
      continue;
    }
    out.push(result.data);
  }
  return out;
}

export function mergeThemes(builtins: Theme[], user: Theme[]): Theme[] {
  const builtinIds = new Set(builtins.map((t) => t.id));
  return [...builtins, ...user.filter((t) => !builtinIds.has(t.id))];
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test -- load`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/theme/load.ts packages/client/src/theme/load.test.ts
git commit -m "feat(desktop): load and merge user theme files"
```

---

### Task 9: Theme store slice + persistence

**Files:**
- Modify: `packages/client/src/store/store.ts`
- Test: `packages/client/src/store/store.test.ts` (append cases)

- [ ] **Step 1: Write the failing test (append to `store.test.ts`)**

```ts
import { describe, it, expect } from "vitest";
import { createSessionStore } from "./store.js";
import { BUILTIN_THEMES } from "../theme/builtins/index.js";

describe("theme slice", () => {
  it("defaults to quiet-editorial / system and exposes setters", () => {
    const store = createSessionStore();
    expect(store.getState().themeId).toBe("quiet-editorial");
    expect(store.getState().themeMode).toBe("system");
    expect(store.getState().availableThemes).toEqual([]);

    store.getState().setAvailableThemes(BUILTIN_THEMES);
    store.getState().setThemeId("warm-refined");
    store.getState().setThemeMode("dark");

    expect(store.getState().availableThemes).toHaveLength(3);
    expect(store.getState().themeId).toBe("warm-refined");
    expect(store.getState().themeMode).toBe("dark");
  });

  it("persists themeId + themeMode across store instances", () => {
    createSessionStore().getState().setThemeId("technical-precision");
    expect(createSessionStore().getState().themeId).toBe("technical-precision");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- store`
Expected: FAIL — `themeId` undefined / `setThemeId` not a function.

- [ ] **Step 3: Edit `store.ts`**

Add the import near the top:
```ts
import type { Theme, ThemeMode } from "../theme/schema.js";
```

Extend the `SessionState` interface (add these fields after `activeSessionId`):
```ts
  themeId: string;
  themeMode: ThemeMode;
  availableThemes: Theme[];

  setThemeId(id: string): void;
  setThemeMode(mode: ThemeMode): void;
  setAvailableThemes(themes: Theme[]): void;
```

Replace the settings type + `loadSettings`/`saveSettings` so they include theme prefs:
```ts
interface PersistedSettings {
  daemonUrl: string;
  userId: string;
  themeId: string;
  themeMode: ThemeMode;
}

function loadSettings(): PersistedSettings {
  const fallback: PersistedSettings = {
    daemonUrl: "ws://127.0.0.1:7878",
    userId: `gui-${Math.random().toString(36).slice(2, 8)}`,
    themeId: "quiet-editorial",
    themeMode: "system",
  };
  if (typeof localStorage === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    return { ...fallback, ...(JSON.parse(raw) as Partial<PersistedSettings>) };
  } catch {
    return fallback;
  }
}

function saveSettings(s: PersistedSettings): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    /* ignore quota / disabled storage */
  }
}

function currentSettings(get: () => SessionState): PersistedSettings {
  const s = get();
  return { daemonUrl: s.daemonUrl, userId: s.userId, themeId: s.themeId, themeMode: s.themeMode };
}
```

In `createSessionStore`, add the initial fields and setters, and update the existing `setDaemonUrl`/`setUserId` to use `currentSettings`:
```ts
    daemonUrl: initial.daemonUrl,
    userId: initial.userId,
    themeId: initial.themeId,
    themeMode: initial.themeMode,
    availableThemes: [],
    connection: "disconnected",
    sessions: new Map(),
    transcripts: new Map(),
    activeSessionId: undefined,

    setConnection: (state, error) => set({ connection: state, connectionError: error }),
    setActiveSession: (sessionId) => set({ activeSessionId: sessionId }),
    setDaemonUrl: (url) => { set({ daemonUrl: url }); saveSettings(currentSettings(get)); },
    setUserId: (userId) => { set({ userId }); saveSettings(currentSettings(get)); },
    setThemeId: (id) => { set({ themeId: id }); saveSettings(currentSettings(get)); },
    setThemeMode: (mode) => { set({ themeMode: mode }); saveSettings(currentSettings(get)); },
    setAvailableThemes: (themes) => set({ availableThemes: themes }),
```

> `setDaemonUrl`/`setUserId` previously hand-built the settings object; routing them through `currentSettings(get)` keeps all four prefs in sync (DRY) and preserves their existing behavior.

- [ ] **Step 4: Run the full client suite**

Run: `pnpm --filter @cadre/client test`
Expected: PASS — new theme-slice tests pass; existing store/app/component tests unaffected.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/store.ts packages/client/src/store/store.test.ts
git commit -m "feat(desktop): add theme slice with persisted selection"
```

---

### Task 10: Bootstrap wiring + settings UI

**Files:**
- Create: `packages/client/src/theme/bootstrap.ts`
- Create: `packages/client/src/theme/tauriThemes.ts`
- Create: `packages/client/src/theme/index.ts`
- Create: `packages/client/src/components/ThemeControls.tsx`
- Modify: `packages/client/src/components/ConnectionBar.tsx`
- Test: `packages/client/src/theme/bootstrap.test.ts`

- [ ] **Step 1: Write the failing test for `effectiveMode`/`startThemeBootstrap`**

```ts
import { describe, it, expect, vi } from "vitest";
import { effectiveMode, startThemeBootstrap } from "./bootstrap.js";
import { createSessionStore } from "../store/store.js";
import { BUILTIN_THEMES } from "./builtins/index.js";

describe("effectiveMode", () => {
  it("resolves system to the OS preference", () => {
    expect(effectiveMode("system", true)).toBe("dark");
    expect(effectiveMode("system", false)).toBe("light");
    expect(effectiveMode("light", true)).toBe("light");
    expect(effectiveMode("dark", false)).toBe("dark");
  });
});

describe("startThemeBootstrap", () => {
  it("applies the selected theme and re-applies on change", () => {
    const root = document.createElement("div");
    const mql = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as MediaQueryList;
    const store = createSessionStore();
    store.getState().setAvailableThemes(BUILTIN_THEMES);
    store.getState().setThemeId("quiet-editorial");
    store.getState().setThemeMode("light");

    const stop = startThemeBootstrap(store, { mql, root });
    expect(root.dataset.mode).toBe("light");
    const before = root.style.getPropertyValue("--primary");

    store.getState().setThemeMode("dark");
    expect(root.dataset.mode).toBe("dark");
    expect(root.style.getPropertyValue("--primary")).not.toBe(before);

    stop();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- bootstrap`
Expected: FAIL with "Cannot find module './bootstrap.js'".

- [ ] **Step 3: Implement `bootstrap.ts`**

```ts
import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";
import type { ThemeMode } from "./schema.js";
import { resolveTheme, type Mode } from "./resolve.js";
import { applyTheme } from "./apply.js";

export function effectiveMode(mode: ThemeMode, prefersDark: boolean): Mode {
  if (mode === "system") return prefersDark ? "dark" : "light";
  return mode;
}

export function startThemeBootstrap(
  store: StoreApi<SessionState>,
  opts: { mql?: MediaQueryList; root?: HTMLElement } = {},
): () => void {
  const mql =
    opts.mql ?? (typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: dark)") : undefined);

  let lastKey = "";
  function apply(): void {
    const st = store.getState();
    const theme = st.availableThemes.find((t) => t.id === st.themeId) ?? st.availableThemes[0];
    if (!theme) return;
    const mode = effectiveMode(st.themeMode, mql?.matches ?? false);
    const key = `${theme.id}:${mode}`;
    if (key === lastKey) return; // skip churn from unrelated store updates (session events, etc.)
    lastKey = key;
    applyTheme(resolveTheme(theme, mode), mode, opts.root);
  }

  apply();
  const unsub = store.subscribe(apply);
  const onChange = (): void => apply();
  mql?.addEventListener?.("change", onChange);

  return () => {
    unsub();
    mql?.removeEventListener?.("change", onChange);
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test -- bootstrap`
Expected: PASS (2 tests).

- [ ] **Step 5: Implement `tauriThemes.ts`** (the only Tauri-coupled module)

```ts
import type { ThemeFileReader } from "./load.js";
import type { Theme } from "./schema.js";

async function tauri() {
  const fs = await import("@tauri-apps/plugin-fs");
  const path = await import("@tauri-apps/api/path");
  return { fs, path };
}

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function themesDir(): Promise<string> {
  const { path } = await tauri();
  return path.join(await path.appConfigDir(), "themes");
}

export function tauriThemeReader(): ThemeFileReader {
  return {
    async listJsonFiles() {
      if (!isTauri()) throw new Error("not running under Tauri");
      const { fs } = await tauri();
      const dir = await themesDir();
      try {
        await fs.mkdir(dir, { recursive: true });
      } catch {
        /* already exists */
      }
      const entries = await fs.readDir(dir);
      const out: { name: string; contents: string }[] = [];
      for (const entry of entries) {
        if (!entry.isFile || !entry.name.endsWith(".json")) continue;
        const full = `${dir}/${entry.name}`;
        out.push({ name: entry.name, contents: await fs.readTextFile(full) });
      }
      return out;
    },
  };
}

export async function exportTheme(theme: Theme): Promise<string> {
  if (!isTauri()) throw new Error("not running under Tauri");
  const { fs } = await tauri();
  const dir = await themesDir();
  await fs.mkdir(dir, { recursive: true });
  const file = `${dir}/${theme.id}.json`;
  await fs.writeTextFile(file, JSON.stringify(theme, null, 2));
  return file;
}
```

> The `@tauri-apps/plugin-fs` v2 `readDir` entry shape (`isFile`, `name`) and path handling may need a tweak against the installed version — confirm in the manual-verification task. These are dynamic imports so they never load (and never break) in the browser/vitest where `isTauri()` is false.

- [ ] **Step 6: Implement `theme/index.ts` (barrel)**

```ts
export * from "./schema.js";
export * from "./resolve.js";
export * from "./apply.js";
export * from "./load.js";
export * from "./bootstrap.js";
export { BUILTIN_THEMES } from "./builtins/index.js";
```

- [ ] **Step 7: Implement `components/ThemeControls.tsx`**

```tsx
import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { exportTheme } from "../theme/tauriThemes.js";
import type { ThemeMode } from "../theme/schema.js";

const MODES: ThemeMode[] = ["light", "dark", "system"];

export function ThemeControls() {
  const themes = useSessionState(useShallow((s) => s.availableThemes.map((t) => [t.id, t.name] as const)));
  const themeId = useSessionState((s) => s.themeId);
  const mode = useSessionState((s) => s.themeMode);
  const setThemeId = useSessionState((s) => s.setThemeId);
  const setThemeMode = useSessionState((s) => s.setThemeMode);
  const active = useSessionState((s) => s.availableThemes.find((t) => t.id === s.themeId));

  return (
    <div className="flex items-center gap-2">
      <select
        className="rounded-md border border-border bg-background px-2 py-1 text-xs"
        value={themeId}
        onChange={(e) => setThemeId(e.target.value)}
      >
        {themes.map(([id, name]) => (
          <option key={id} value={id}>{name}</option>
        ))}
      </select>
      <div className="flex overflow-hidden rounded-md border border-border text-xs">
        {MODES.map((m) => (
          <button
            key={m}
            className={cn("px-2 py-1 capitalize", mode === m ? "bg-primary text-primary-foreground" : "hover:bg-accent")}
            onClick={() => setThemeMode(m)}
          >
            {m}
          </button>
        ))}
      </div>
      <button
        className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
        onClick={() => active && void exportTheme(active).catch(() => {})}
      >
        Export
      </button>
    </div>
  );
}
```

- [ ] **Step 8: Mount `<ThemeControls/>` in `ConnectionBar.tsx`**

Add the import:
```tsx
import { ThemeControls } from "./ThemeControls.js";
```
Then, inside the `ml-auto` div, add `<ThemeControls />` as its first child (before the Connect/Disconnect button):
```tsx
      <div className="ml-auto flex items-center gap-2">
        <ThemeControls />
        {connection === "connected" ? (
```

- [ ] **Step 9: Run the full suite + typecheck**

Run: `pnpm --filter @cadre/client test && pnpm --filter @cadre/client typecheck`
Expected: PASS. (`@tauri-apps/*` are dynamically imported and unreferenced in tests; if typecheck complains they're missing, they get installed in Task 11 — run this step after Task 11, or install them now.)

- [ ] **Step 10: Commit**

```bash
git add packages/client/src/theme/bootstrap.ts packages/client/src/theme/bootstrap.test.ts packages/client/src/theme/tauriThemes.ts packages/client/src/theme/index.ts packages/client/src/components/ThemeControls.tsx packages/client/src/components/ConnectionBar.tsx
git commit -m "feat(desktop): theme bootstrap, picker, and export controls"
```

---

### Task 11: Tauri filesystem plugin + JS deps + wiring in main

**Files:**
- Modify: `packages/client/package.json` (JS deps)
- Modify: `packages/client/src-tauri/Cargo.toml`
- Modify: `packages/client/src-tauri/src/main.rs`
- Create: `packages/client/src-tauri/capabilities/default.json` (grants the fs scope)
- Modify: `packages/client/src/main.tsx`

- [ ] **Step 1: Add the JS deps**

Run:
```bash
pnpm --filter @cadre/client add @tauri-apps/api@^2.0.0 @tauri-apps/plugin-fs@^2.0.0
```

- [ ] **Step 2: Add the Rust plugin to `Cargo.toml`** (append to `[dependencies]`)

```toml
tauri-plugin-fs = "2"
```

- [ ] **Step 3: Register the plugin in `src/main.rs`**

```rust
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .run(tauri::generate_context!())
        .expect("error while running CADRE");
}
```

- [ ] **Step 4: Grant the fs capability**

Create `packages/client/src-tauri/capabilities/default.json`:
```json
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "default",
  "description": "Read and write CADRE theme files in the app config directory.",
  "windows": ["main"],
  "permissions": [
    "fs:allow-mkdir",
    "fs:allow-read-dir",
    "fs:allow-read-text-file",
    "fs:allow-write-text-file",
    {
      "identifier": "fs:scope",
      "allow": [{ "path": "$APPCONFIG/themes" }, { "path": "$APPCONFIG/themes/*" }]
    }
  ]
}
```
Tauri 2 auto-loads `src-tauri/capabilities/*.json`, so no `tauri.conf.json` change is needed. Leave the generated files under `gen/schemas/` untouched — they are regenerated by the Tauri build.

- [ ] **Step 5: Wire loading + bootstrap into `main.tsx`**

```tsx
import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";
import { BUILTIN_THEMES } from "./theme/builtins/index.js";
import { loadUserThemes, mergeThemes } from "./theme/load.js";
import { tauriThemeReader } from "./theme/tauriThemes.js";
import { startThemeBootstrap } from "./theme/bootstrap.js";
import "./fonts.js";
import "./styles.css";

const store = createSessionStore();
const engine = createEngine();
const controller = createController(store, engine);

// Built-ins apply immediately; user themes merge in once disk read resolves.
store.getState().setAvailableThemes(BUILTIN_THEMES);
startThemeBootstrap(store);
void loadUserThemes(tauriThemeReader(), (m) => console.warn(m)).then((user) => {
  if (user.length) store.getState().setAvailableThemes(mergeThemes(BUILTIN_THEMES, user));
});

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppProvider value={{ store, controller }}>
      <App />
    </AppProvider>
  </React.StrictMode>,
);
```

> `./fonts.js` is created in Task 12; if executing strictly in order, create an empty `src/fonts.ts` first (`export {};`) so this import resolves, then fill it in Task 12.

- [ ] **Step 6: Verify build + tests**

Run: `pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client test && pnpm --filter @cadre/client build`
Expected: PASS — typecheck clean (tauri deps now installed), suite green, Vite build succeeds.

- [ ] **Step 7: Commit**

```bash
git add packages/client/package.json packages/client/src-tauri/Cargo.toml packages/client/src-tauri/Cargo.lock packages/client/src-tauri/src/main.rs packages/client/src-tauri/capabilities/default.json packages/client/src/main.tsx
git commit -m "feat(desktop): load user theme files via tauri fs"
```

---

### Task 12: Self-host fonts

**Files:**
- Modify: `packages/client/package.json`
- Create (or replace the placeholder): `packages/client/src/fonts.ts`

- [ ] **Step 1: Add the font packages**

Run:
```bash
pnpm --filter @cadre/client add @fontsource/fraunces @fontsource/hanken-grotesk @fontsource/schibsted-grotesk @fontsource/figtree @fontsource/instrument-serif @fontsource/jetbrains-mono
```

- [ ] **Step 2: Implement `src/fonts.ts`**

```ts
// Self-host the built-in themes' fonts (offline-first; no CDN).
// Family names here MUST match the `fonts.*` values in builtins/*.json.
import "@fontsource/fraunces/400.css";
import "@fontsource/fraunces/600.css";
import "@fontsource/hanken-grotesk/400.css";
import "@fontsource/hanken-grotesk/500.css";
import "@fontsource/hanken-grotesk/600.css";
import "@fontsource/schibsted-grotesk/400.css";
import "@fontsource/schibsted-grotesk/500.css";
import "@fontsource/schibsted-grotesk/700.css";
import "@fontsource/figtree/400.css";
import "@fontsource/figtree/500.css";
import "@fontsource/figtree/600.css";
import "@fontsource/instrument-serif/400.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
```

- [ ] **Step 3: Verify build**

Run: `pnpm --filter @cadre/client build`
Expected: PASS — fonts bundled, no missing-module errors.

- [ ] **Step 4: Commit**

```bash
git add packages/client/package.json packages/client/src/fonts.ts
git commit -m "feat(desktop): self-host built-in theme fonts via fontsource"
```

---

### Task 13: Manual verification

**Files:** none (verification only).

- [ ] **Step 1: Run the daemon + GUI**

```bash
node packages/cli/dist/bin.js up
pnpm --filter @cadre/client tauri dev
```
(Build packages first if needed: `pnpm -r build`.)

- [ ] **Step 2: Verify theme switching**

In the window: use the theme picker to switch across **Quiet Editorial**, **Technical Precision**, **Warm Refined**; toggle **light / dark / system**. Confirm fonts, colors, radius, and density all change live, transcript stays monospaced, and the OS preference is followed in "system".

- [ ] **Step 3: Verify user themes**

Click **Export** (writes `<APPCONFIG>/cadre/themes/<id>.json` — e.g. `%APPDATA%\dev.cadre.desktop\themes\` on Windows). Edit a copy (new `id`/`name`, change `accent`), restart the app, confirm it appears in the picker and applies. Drop in a deliberately malformed JSON and confirm it's skipped (console warning) without crashing.

- [ ] **Step 4: Report observations**

Write down what was tried and what happened (per the spec's "no UI success claimed without running"). Note any `@tauri-apps/plugin-fs` v2 API mismatch found in `tauriThemes.ts` and fix it if so (re-run Task 11 verification).

- [ ] **Step 5: Commit any fixes**

```bash
git add -A packages/client
git commit -m "fix(desktop): adjust theme fs loading after manual verification"
```
(Skip if no changes were needed.)

---

## Notes for the implementer

- **TDD order:** logic modules (Tasks 4, 5, 7, 8, 9, 10-bootstrap) are test-first. Config/styling/wiring (Tasks 1–3, 11, 12) verify via typecheck/test/build and the existing behavior-based suite.
- **Tests stay green throughout:** the component port (Task 3) deliberately preserves all visible text/placeholders, so `App.test.tsx` and `components.test.tsx` never need editing.
- **Headless-first:** every theme module except `tauriThemes.ts` is pure or DI'd and runs under vitest/jsdom with no Tauri. `tauriThemes.ts` is exercised only in Task 13's manual run.
- **DRY/YAGNI:** no in-app JSON editor, no custom font-file loading, no spacing/shadow/motion tokens, no file-watch hot-reload — all explicitly deferred in the spec.

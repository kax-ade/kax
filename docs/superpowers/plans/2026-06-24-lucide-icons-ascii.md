# Lucide Icons + ASCII-only Client UI — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or executing-plans. Steps use checkbox (`- [ ]`).

**Goal:** Replace decorative glyph characters in the desktop client with Lucide icons and convert remaining text punctuation to ASCII, so the entire `packages/client/src` tree is ASCII-only — eliminating the GBK file-corruption class (the `路`/`鈥?` bugs).

**Architecture:** `lucide-react` is already a dependency. Swap glyph literals for Lucide components in JSX chrome; convert text punctuation (`…`,`—`,`·`) to ASCII or Lucide `Dot`; convert TranscriptView's string-builder prefixes to ASCII tags. Update the handful of tests that assert old glyphs. End state: `grep` for non-ASCII in `packages/client/src` returns nothing.

**Tech Stack:** React 18, TypeScript, lucide-react, Vitest, Playwright.

**Conventions:** Run from `cd packages/client`. Commit per group with Conventional Commits, scope `desktop`, no AI co-author. Do not push.

**HARD RULE — ASCII only:** Every edit must be pure ASCII. Do not type any non-ASCII character (no `…`, `—`, `·`, `●`, `⚙`, smart quotes) into any file, including comments and commit messages. Use Lucide components or ASCII. After the work, `python -c "..."` scan (final task) must report zero non-ASCII bytes in `src/`.

**Icon sizing convention:** inline status/marker icons use `className="h-3.5 w-3.5"` (dots `h-2.5 w-2.5`), `aria-hidden` when purely decorative, or keep an existing `aria-label` on the wrapping element. Import from `"lucide-react"`.

---

## Task 1: Sidebar + ConnectionBar + DockTab chrome icons

**Files:** `src/components/WorkspaceSidebar.tsx`, `src/components/ConnectionBar.tsx`, `src/dock/DockTab.tsx`

- [ ] **WorkspaceSidebar**: add `import { Settings, MoreHorizontal } from "lucide-react";`
  - Footer button: replace `<span aria-hidden>⚙</span> Settings` with `<Settings className="h-3.5 w-3.5" aria-hidden /> Settings`.
  - Worktree overflow trigger content `⋯` → `<MoreHorizontal className="h-4 w-4" aria-hidden />` (keep the `aria-label={`worktree actions ${worktree.ref}`}` on the Button).
- [ ] **ConnectionBar**: add `import { Circle } from "lucide-react";`
  - Replace the status dot span (`>●<`) with `<Circle className={cn("h-2.5 w-2.5 fill-current", DOT[connection] ?? "text-muted-foreground")} aria-hidden />`. Add `import { cn } from "../lib/utils.js";` if not present. Keep the `DOT` color map.
- [ ] **DockTab**: add `import { Circle, X } from "lucide-react";`
  - Dirty dot: replace the `●` span with `<Circle className={cn("h-2 w-2", dirty ? "fill-current text-primary" : "text-transparent")} aria-hidden />` (keep `cn`).
  - Close button content `×` → `<X className="h-3 w-3" aria-hidden />` (keep `aria-label={`close ${title}`}`).
- [ ] Run: `npx tsc --noEmit && npx vitest run src/components/WorkspaceSidebar.test.tsx src/components/ConnectionBar.test.tsx src/dock/DockTab.test.tsx` → PASS. (If DockTab.test asserts the `×`/`●` text, update it to query the `close ${title}` button by role/label instead.)
- [ ] Commit: `feat(desktop): use lucide icons for sidebar, connection bar, dock tab`

---

## Task 2: SessionPanel + PermissionPrompt + SharePanel icons

**Files:** `src/components/SessionPanel.tsx`, `src/components/PermissionPrompt.tsx`, `src/components/SharePanel.tsx`

- [ ] **SessionPanel**: add `import { Crown, Eye, Key } from "lucide-react";`
  - Role marker (`★`/`👁`): replace `role === "owner" ? "★" : role === "observer" ? "👁" : ""` with a small render: `{role === "owner" ? <Crown className="h-3 w-3" aria-label="owner" /> : role === "observer" ? <Eye className="h-3 w-3" aria-label="observer" /> : null}`.
  - Turn key (`🔑`) at both spots: replace `🔑 {holderText}...` / `🔑 Keyboard free` with `<Key className="inline h-3 w-3" aria-hidden /> {holderText}...` and `<Key className="inline h-3 w-3" aria-hidden /> Keyboard free`.
  - The em-dashes in titles/messages (`${v.name} — ${role}`, `Session ended — ...`, `Read-only mirror — ...`, `Observer role — ...`): replace ` — ` with ` - ` (ASCII hyphen with spaces).
- [ ] **PermissionPrompt**: add `import { Check, X } from "lucide-react";`
  - Replace `{resolution.decision === "allow" ? "✓ Approved" : "✗ Denied"} by {resolution.name}` with:
    `{resolution.decision === "allow" ? <><Check className="inline h-3 w-3" aria-hidden /> Approved</> : <><X className="inline h-3 w-3" aria-hidden /> Denied</>} by {resolution.name}`.
- [ ] **SharePanel**: add `import { Circle } from "lucide-react";`
  - Online marker: replace `{user.online ? "●" : "○"} {user.displayName}` with `<Circle className={cn("inline h-2.5 w-2.5", user.online ? "fill-current text-ok" : "text-muted-foreground")} aria-hidden /> {user.displayName}` (add `cn` import).
  - `loading…` → `loading...`; share row `{s.displayName} — {s.role}` → `{s.displayName} - {s.role}`.
- [ ] Update tests: `src/components/SharePanel.test.tsx` lines using `/bea — observer/i` and `/cal — collaborator/i` → `/bea - observer/i` and `/cal - collaborator/i`; the comment on line 54 (`// self — excluded`) → `// self - excluded`.
- [ ] Run: `npx tsc --noEmit && npx vitest run src/components/SessionPanel.test.tsx src/components/PermissionPrompt.test.tsx src/components/SharePanel.test.tsx` → PASS.
- [ ] Commit: `feat(desktop): use lucide icons for session, permission, share panels`

---

## Task 3: Settings separators + placeholders (Dot + ASCII)

**Files:** `src/components/settings/ConnectionSettings.tsx`, `src/components/settings/AboutSettings.tsx`, `src/components/settings/KeybindingsSettings.tsx`, `src/components/MessageInput.tsx`, `src/components/EditorPanel.tsx`

- [ ] **ConnectionSettings**: add `import { Dot } from "lucide-react";`. Replace the ` · ` separator in the Status/Transport line with an inline Dot: `Status: <span className="text-foreground">{connection}</span> <Dot className="inline h-4 w-4 align-middle" aria-hidden /> Transport: <span className="text-foreground">{transportLabel}</span>`.
- [ ] **AboutSettings**: add `import { Dot } from "lucide-react";`. Replace `<> · {transportMode.mode}</>` with `<> <Dot className="inline h-4 w-4 align-middle" aria-hidden /> {transportMode.mode}</>`.
- [ ] **KeybindingsSettings**: `"Press keys…"` → `"Press keys..."`.
- [ ] **MessageInput**: `placeholder="Type a message…"` → `placeholder="Type a message..."`; rendered `Read-only mirror — this session...` → `Read-only mirror - this session...`.
- [ ] **EditorPanel**: `Loading…` → `Loading...`.
- [ ] Update tests: `src/components/components.test.tsx:58` and `src/components/SessionPanel.test.tsx:54` — `getByPlaceholderText("Type a message…")` → `getByPlaceholderText("Type a message...")`.
- [ ] Run: `npx tsc --noEmit && npx vitest run src/components/settings src/components/components.test.tsx src/components/SessionPanel.test.tsx src/components/EditorPanel.test.tsx` → PASS.
- [ ] Commit: `feat(desktop): lucide Dot separators and ASCII placeholders in settings/inputs`

---

## Task 4: TranscriptView line prefixes -> ASCII tags

**Files:** `src/components/TranscriptView.tsx`, `src/components/TranscriptView.test.tsx`

Transcript lines are built as plain strings by `lineFor` and `ToolEventView`, so use ASCII tags (not icons) to stay text-based and ASCII.

- [ ] In `lineFor`: `⚙ ${...}` -> `[tool] ${...}`; `✓ ${...}` -> `[ok] ${...}`; `· ${...}` -> `[status] ${...}`; `✖ ${...}` -> `[error] ${...}`.
- [ ] In `ToolEventView`: `⚙ ${name}` -> `[tool] ${name}` (both the `summary` and any inline); `✓ ${toolCallId}` -> `[ok] ${toolCallId}`; `✓ ${content}` -> `[ok] ${content}`. Replace every `✓`/`⚙` in this file.
- [ ] Update `TranscriptView.test.tsx:53`: `getByText("✓ AppShell renders the client frame.")` -> `getByText("[ok] AppShell renders the client frame.")`.
- [ ] Run: `npx tsc --noEmit && npx vitest run src/components/TranscriptView.test.tsx` -> PASS.
- [ ] Commit: `refactor(desktop): ASCII tags for transcript line prefixes`

---

## Task 5: Scenario titles + comments + sweep

**Files:** `src/scenarios/registry.tsx`, `src/theme/load.ts`, `src/components/DockArea.tsx`, `src/components/EditorPanel.tsx`, any remaining.

- [ ] In `registry.tsx`: replace every `—` in scenario `title`/`description` strings with `-` (e.g. `"Settings — Appearance"` -> `"Settings - Appearance"`), and the `⋯` in the worktree-actions description with `...`.
- [ ] Replace `—` in comments in `theme/load.ts`, `DockArea.tsx`, `EditorPanel.tsx`, and anywhere else with `-` (ASCII). Comments must be ASCII too.
- [ ] **Final sweep — must be zero:**
  ```bash
  cd packages/client && python -c "
  import glob
  bad=0
  for f in glob.glob('src/**/*.ts*', recursive=True):
      t=open(f,encoding='utf-8').read()
      for i,line in enumerate(t.splitlines(),1):
          na=[hex(ord(c)) for c in line if ord(c)>127]
          if na: bad+=1; print(f,i,na)
  print('NON_ASCII_LINES', bad)
  "
  ```
  Expected: `NON_ASCII_LINES 0`. If any remain, convert them (icon or ASCII) and re-run.
- [ ] Run full suite: `npx tsc --noEmit && npx vitest run` -> all pass.
- [ ] Commit: `chore(desktop): scrub remaining non-ASCII from scenarios and comments`

---

## Final verification (reviewer (Claude) runs e2e + screenshots; do NOT run Playwright in headless env)
- `npx tsc --noEmit && npx vitest run` green; the ASCII sweep reports 0.

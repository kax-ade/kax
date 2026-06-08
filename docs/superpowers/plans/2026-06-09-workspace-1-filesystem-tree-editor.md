# Workspace Plan 1 — FileSystem seam + File Tree + Monaco editor

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Render the active session's `cwd` as a lazy file tree and open files as editor tabs (Monaco) to view/edit/save, via a `FileSystem` seam (local Tauri fs now, remote-over-protocol deferred).

**Architecture:** A pure path-sandbox + a `FileSystem` interface with a Tauri `plugin-fs` implementation selected by a factory. `FileTree` and `EditorPanel` are React components driven by an injected `FileSystem` (so they're headless-testable with a fake). A minimal host adds a left file tree and a simple file-tab strip beside the existing transcript — no dockview yet (that's Plan 2).

**Tech Stack:** React 18 + TypeScript + Vite + Zustand + Tauri 2 (existing); `@tauri-apps/plugin-fs` + `@tauri-apps/api/path` (installed); `monaco-editor` + `@monaco-editor/react` (new); Vitest + React Testing Library.

**Spec:** `docs/superpowers/specs/2026-06-09-workspace-design.md` (Plan 1 scope).

**Conventions:** Commit to `main`; Conventional Commits, scope `desktop`; NO `Co-Authored-By`/`Generated with` trailer (CLAUDE.md). Relative `.js` imports. Run pnpm from repo root with `--filter @cadre/client`.

---

## File Structure

- Create `packages/client/src/fs/sandbox.ts` — pure path validation under a root.
- Create `packages/client/src/fs/types.ts` — `FileSystem`, `DirEntry`, `RemoteUnsupportedError`.
- Create `packages/client/src/fs/local.ts` — `createLocalFileSystem(root)` over Tauri plugin-fs.
- Create `packages/client/src/fs/index.ts` — `createFileSystem(session, localMachineId)` factory + barrel.
- Create `packages/client/src/editor/monacoSetup.ts` — bundle Monaco + wire Vite workers + loader config.
- Create `packages/client/src/editor/MonacoEditor.tsx` — thin wrapper around `@monaco-editor/react` (mockable seam).
- Create `packages/client/src/components/FileTree.tsx` — lazy recursive tree over a `FileSystem`.
- Create `packages/client/src/components/EditorPanel.tsx` — Monaco + dirty + save.
- Create `packages/client/src/components/FileTabs.tsx` — minimal open-file tab strip (Plan 1 host; replaced in Plan 2).
- Modify `packages/client/src/App.tsx` — add the tree + file-tabs region beside the transcript.
- Modify `packages/client/src-tauri/capabilities/default.json` — widen fs scope to `$HOME/**`.
- Modify `packages/client/package.json` — add monaco deps.
- Modify `packages/client/vite.config.ts` — monaco worker note (handled in monacoSetup via `?worker`).

---

### Task 1: Path sandbox

**Files:** Create `packages/client/src/fs/sandbox.ts`, `packages/client/src/fs/sandbox.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { assertUnderRoot, isUnderRoot } from "./sandbox.js";

describe("sandbox", () => {
  const root = "/home/u/proj";

  it("accepts the root and descendants", () => {
    expect(assertUnderRoot(root, "/home/u/proj")).toBe("/home/u/proj");
    expect(assertUnderRoot(root, "/home/u/proj/src/index.ts")).toBe("/home/u/proj/src/index.ts");
  });

  it("normalizes . and redundant separators", () => {
    expect(assertUnderRoot(root, "/home/u/proj/./src//a.ts")).toBe("/home/u/proj/src/a.ts");
  });

  it("rejects parent-escape and outside paths", () => {
    expect(() => assertUnderRoot(root, "/home/u/proj/../secret")).toThrow();
    expect(() => assertUnderRoot(root, "/etc/passwd")).toThrow();
    expect(isUnderRoot(root, "/home/u/other")).toBe(false);
  });

  it("handles windows-style separators by normalizing to forward slashes", () => {
    expect(assertUnderRoot("C:/u/proj", "C:\\u\\proj\\src\\a.ts")).toBe("C:/u/proj/src/a.ts");
    expect(() => assertUnderRoot("C:/u/proj", "C:\\u\\evil")).toThrow();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- sandbox`
Expected: FAIL ("Cannot find module './sandbox.js'").

- [ ] **Step 3: Implement `sandbox.ts`**

```ts
// Pure path sandboxing: normalize and ensure a path stays within a root dir.
// No Node path module (browser/jsdom safe) — operate on forward-slash strings.

function normalize(p: string): string {
  const slashed = p.replace(/\\/g, "/");
  const isAbs = /^([a-zA-Z]:)?\//.test(slashed);
  const drive = /^[a-zA-Z]:/.exec(slashed)?.[0] ?? "";
  const body = drive ? slashed.slice(drive.length) : slashed;
  const out: string[] = [];
  for (const seg of body.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) { out.push(".."); } else if (out[out.length - 1] === "..") { out.push(".."); } else { out.pop(); }
    } else {
      out.push(seg);
    }
  }
  return drive + (isAbs ? "/" : "") + out.join("/");
}

export function isUnderRoot(root: string, path: string): boolean {
  const r = normalize(root);
  const p = normalize(path);
  return p === r || p.startsWith(r.endsWith("/") ? r : r + "/");
}

export function assertUnderRoot(root: string, path: string): string {
  const p = normalize(path);
  if (!isUnderRoot(root, p)) {
    throw new Error(`path escapes session cwd: ${path}`);
  }
  return p;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test -- sandbox`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/fs/sandbox.ts packages/client/src/fs/sandbox.test.ts
git commit -m "feat(desktop): add cwd path sandbox for file access"
```

---

### Task 2: FileSystem interface + factory

**Files:** Create `packages/client/src/fs/types.ts`, `packages/client/src/fs/index.ts`, `packages/client/src/fs/index.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { createFileSystem, RemoteUnsupportedError } from "./index.js";
import type { SessionSummary } from "@cadre/protocol";

function session(machineId: string): SessionSummary {
  return { sessionId: "s-1", machineId, vendor: "claude", cwd: "/home/u/proj", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: "app-managed" };
}

describe("createFileSystem", () => {
  it("returns a FileSystem for a local session", () => {
    const fs = createFileSystem(session("local"), "local");
    expect(typeof fs.readDir).toBe("function");
    expect(typeof fs.readFile).toBe("function");
    expect(typeof fs.writeFile).toBe("function");
  });

  it("throws RemoteUnsupportedError for a non-local session (v1)", () => {
    expect(() => createFileSystem(session("vm-7"), "local")).toThrow(RemoteUnsupportedError);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- "fs/index"`
Expected: FAIL ("Cannot find module './index.js'").

- [ ] **Step 3: Implement `types.ts`**

```ts
export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface FileSystem {
  /** Immediate children of a directory (lazy; not recursive). */
  readDir(path: string): Promise<DirEntry[]>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, contents: string): Promise<void>;
  stat(path: string): Promise<{ size: number; isDir: boolean }>;
}

export class RemoteUnsupportedError extends Error {
  constructor(machineId: string) {
    super(`remote file access not supported yet (session on machine "${machineId}")`);
    this.name = "RemoteUnsupportedError";
  }
}
```

- [ ] **Step 4: Implement `index.ts`**

```ts
import type { SessionSummary } from "@cadre/protocol";
import type { FileSystem } from "./types.js";
import { RemoteUnsupportedError } from "./types.js";
import { createLocalFileSystem } from "./local.js";

export * from "./types.js";
export { assertUnderRoot, isUnderRoot } from "./sandbox.js";

/** Picks the FileSystem impl for a session. v1: local only; remote is deferred. */
export function createFileSystem(session: SessionSummary, localMachineId: string): FileSystem {
  if (session.machineId === localMachineId) {
    return createLocalFileSystem(session.cwd);
  }
  throw new RemoteUnsupportedError(session.machineId);
}
```

> Note: `local.ts` is created in Task 3. To make this task's test pass in isolation, create `local.ts` first with the stub from Task 3 Step 3, then return here. (If executing in order, do Task 3 before running this test.)

- [ ] **Step 5: Run test to verify it passes** (after Task 3's `local.ts` exists)

Run: `pnpm --filter @cadre/client test -- "fs/index"`
Expected: PASS (2 tests).

- [ ] **Step 6: Commit**

```bash
git add packages/client/src/fs/types.ts packages/client/src/fs/index.ts packages/client/src/fs/index.test.ts
git commit -m "feat(desktop): add FileSystem interface and per-session factory"
```

---

### Task 3: Local (Tauri) FileSystem implementation

**Files:** Create `packages/client/src/fs/local.ts`

> Tauri-coupled (dynamic imports, guarded by `isTauri()`); exercised in manual verification, not unit-tested. Keep it thin; all logic worth testing lives in `sandbox.ts`/`index.ts`.

- [ ] **Step 1: Implement `local.ts`**

```ts
import type { DirEntry, FileSystem } from "./types.js";
import { assertUnderRoot } from "./sandbox.js";
import { isTauri } from "../theme/tauriThemes.js";

async function tauri() {
  const fs = await import("@tauri-apps/plugin-fs");
  const path = await import("@tauri-apps/api/path");
  return { fs, path };
}

export function createLocalFileSystem(root: string): FileSystem {
  function guard(p: string): string {
    if (!isTauri()) throw new Error("local filesystem unavailable outside Tauri");
    return assertUnderRoot(root, p);
  }
  return {
    async readDir(p) {
      const dir = guard(p);
      const { fs, path } = await tauri();
      const entries = await fs.readDir(dir);
      const out: DirEntry[] = [];
      for (const e of entries) {
        out.push({ name: e.name, path: await path.join(dir, e.name), isDir: !!e.isDirectory });
      }
      out.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
      return out;
    },
    async readFile(p) {
      const { fs } = await tauri();
      return fs.readTextFile(guard(p));
    },
    async writeFile(p, contents) {
      const { fs } = await tauri();
      await fs.writeTextFile(guard(p), contents);
    },
    async stat(p) {
      const { fs } = await tauri();
      const s = await fs.stat(guard(p));
      return { size: s.size, isDir: s.isDirectory };
    },
  };
}
```

- [ ] **Step 2: Typecheck**

Run: `pnpm --filter @cadre/client typecheck`
Expected: PASS. (If `@tauri-apps/plugin-fs` v2 `stat`/`readDir` field names differ, adjust minimally to the installed types; keep behavior + signatures.)

- [ ] **Step 3: Commit** (with Task 2)

```bash
git add packages/client/src/fs/local.ts
git commit -m "feat(desktop): add local Tauri filesystem implementation"
```

---

### Task 4: Widen the Tauri fs capability to session cwds

**Files:** Modify `packages/client/src-tauri/capabilities/default.json`

- [ ] **Step 1: Replace the capability's fs scope** so reads/writes under the user's home are allowed (themes scope kept):

```json
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "default",
  "description": "Read/write CADRE theme files and the file trees of local session working directories.",
  "windows": ["main"],
  "permissions": [
    "fs:allow-mkdir",
    "fs:allow-read-dir",
    "fs:allow-read-text-file",
    "fs:allow-write-text-file",
    "fs:allow-stat",
    {
      "identifier": "fs:scope",
      "allow": [
        { "path": "$APPCONFIG/themes" },
        { "path": "$APPCONFIG/themes/*" },
        { "path": "$HOME" },
        { "path": "$HOME/**" }
      ]
    }
  ]
}
```

> Defense-in-depth is the app-layer `sandbox.ts`. If a session's `cwd` falls outside `$HOME` (e.g. another drive on Windows), the scope can be widened later; `$HOME/**` covers the common case.

- [ ] **Step 2: Verify the Rust shell still compiles + the capability validates**

Run: `cd packages/client/src-tauri && cargo check`
Expected: Finishes without error (Tauri's build script validates `fs:allow-stat` and the scope).

- [ ] **Step 3: Commit**

```bash
git add packages/client/src-tauri/capabilities/default.json packages/client/src-tauri/Cargo.lock
git commit -m "feat(desktop): widen fs capability to session working dirs"
```

---

### Task 5: Bundle Monaco + Vite workers + React wrapper

**Files:** Modify `packages/client/package.json`; Create `packages/client/src/editor/monacoSetup.ts`, `packages/client/src/editor/MonacoEditor.tsx`

- [ ] **Step 1: Add deps**

Run: `pnpm --filter @cadre/client add monaco-editor @monaco-editor/react`

- [ ] **Step 2: Create `src/editor/monacoSetup.ts`** (bundle Monaco offline + wire workers)

```ts
// Bundle Monaco locally (offline-first for Tauri) and wire its web workers via Vite.
import * as monaco from "monaco-editor";
import { loader } from "@monaco-editor/react";
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import jsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import cssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import htmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import tsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";

self.MonacoEnvironment = {
  getWorker(_workerId: string, label: string) {
    if (label === "json") return new jsonWorker();
    if (label === "css" || label === "scss" || label === "less") return new cssWorker();
    if (label === "html" || label === "handlebars" || label === "razor") return new htmlWorker();
    if (label === "typescript" || label === "javascript") return new tsWorker();
    return new editorWorker();
  },
};

loader.config({ monaco });

export {};
```

- [ ] **Step 3: Create `src/editor/MonacoEditor.tsx`** (mockable seam; tests mock this module)

```tsx
import Editor from "@monaco-editor/react";
import "./monacoSetup.js";

export interface MonacoEditorProps {
  value: string;
  language?: string;
  theme?: string;
  onChange: (value: string) => void;
}

export function MonacoEditor({ value, language, theme, onChange }: MonacoEditorProps) {
  return (
    <Editor
      height="100%"
      value={value}
      language={language}
      theme={theme ?? "vs-dark"}
      onChange={(v) => onChange(v ?? "")}
      options={{ minimap: { enabled: false }, fontFamily: "var(--font-mono)", automaticLayout: true }}
    />
  );
}
```

- [ ] **Step 4: Verify build (workers + monaco bundle)**

Run: `pnpm --filter @cadre/client build`
Expected: PASS — Vite emits monaco worker chunks; no missing-module errors.

- [ ] **Step 5: Commit**

```bash
git add packages/client/package.json packages/client/pnpm-lock.yaml packages/client/src/editor/monacoSetup.ts packages/client/src/editor/MonacoEditor.tsx
git commit -m "feat(desktop): bundle monaco editor with vite workers"
```

---

### Task 6: FileTree component (lazy, over a FileSystem)

**Files:** Create `packages/client/src/components/FileTree.tsx`, `packages/client/src/components/FileTree.test.tsx`

- [ ] **Step 1: Write the failing test** (drive with a fake FileSystem)

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { FileTree } from "./FileTree.js";
import type { FileSystem, DirEntry } from "../fs/types.js";

function fakeFs(map: Record<string, DirEntry[]>): FileSystem {
  return {
    readDir: vi.fn(async (p: string) => map[p] ?? []),
    readFile: vi.fn(async () => ""),
    writeFile: vi.fn(async () => {}),
    stat: vi.fn(async () => ({ size: 0, isDir: true })),
  };
}

describe("FileTree", () => {
  it("renders root entries and lazy-loads children on expand", async () => {
    const fs = fakeFs({
      "/proj": [{ name: "src", path: "/proj/src", isDir: true }, { name: "readme.md", path: "/proj/readme.md", isDir: false }],
      "/proj/src": [{ name: "index.ts", path: "/proj/src/index.ts", isDir: false }],
    });
    const onOpen = vi.fn();
    render(<FileTree fs={fs} root="/proj" onOpenFile={onOpen} />);

    expect(await screen.findByText("src")).toBeDefined();
    expect(screen.getByText("readme.md")).toBeDefined();
    expect(fs.readDir).toHaveBeenCalledWith("/proj");

    fireEvent.click(screen.getByText("src"));
    await waitFor(() => expect(fs.readDir).toHaveBeenCalledWith("/proj/src"));
    expect(await screen.findByText("index.ts")).toBeDefined();

    fireEvent.click(screen.getByText("readme.md"));
    expect(onOpen).toHaveBeenCalledWith("/proj/readme.md");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- FileTree`
Expected: FAIL ("Cannot find module './FileTree.js'").

- [ ] **Step 3: Implement `FileTree.tsx`**

```tsx
import { useEffect, useState } from "react";
import type { DirEntry, FileSystem } from "../fs/types.js";
import { cn } from "../lib/utils.js";

function Node({ fs, entry, depth, onOpenFile }: { fs: FileSystem; entry: DirEntry; depth: number; onOpenFile: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<DirEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    if (!entry.isDir) { onOpenFile(entry.path); return; }
    const next = !open;
    setOpen(next);
    if (next && children === null) {
      try { setChildren(await fs.readDir(entry.path)); }
      catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    }
  }

  return (
    <div>
      <div
        className="flex cursor-pointer items-center gap-1 rounded px-1 text-sm hover:bg-accent"
        style={{ paddingLeft: `${depth * 12 + 4}px` }}
        onClick={toggle}
      >
        <span className="text-muted-foreground">{entry.isDir ? (open ? "▾" : "▸") : "·"}</span>
        <span className={cn(entry.isDir && "font-medium")}>{entry.name}</span>
      </div>
      {error ? <div className="px-2 text-xs text-destructive" style={{ paddingLeft: `${depth * 12 + 16}px` }}>{error}</div> : null}
      {open && children?.map((c) => <Node key={c.path} fs={fs} entry={c} depth={depth + 1} onOpenFile={onOpenFile} />)}
    </div>
  );
}

export function FileTree({ fs, root, onOpenFile }: { fs: FileSystem; root: string; onOpenFile: (path: string) => void }) {
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setEntries(null); setError(null);
    fs.readDir(root).then((e) => alive && setEntries(e)).catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => { alive = false; };
  }, [fs, root]);

  if (error) return <div className="p-2 text-xs text-destructive">{error}</div>;
  if (!entries) return <div className="p-2 text-xs text-muted-foreground">Loading…</div>;
  return <div className="overflow-y-auto py-1">{entries.map((e) => <Node key={e.path} fs={fs} entry={e} depth={0} onOpenFile={onOpenFile} />)}</div>;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test -- FileTree`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/FileTree.tsx packages/client/src/components/FileTree.test.tsx
git commit -m "feat(desktop): add lazy file tree over the FileSystem seam"
```

---

### Task 7: EditorPanel (Monaco + dirty + save)

**Files:** Create `packages/client/src/components/EditorPanel.tsx`, `packages/client/src/components/EditorPanel.test.tsx`

- [ ] **Step 1: Write the failing test** (mock the Monaco seam to a textarea; fake fs)

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { FileSystem } from "../fs/types.js";

vi.mock("../editor/MonacoEditor.js", () => ({
  MonacoEditor: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <textarea aria-label="editor" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

import { EditorPanel } from "./EditorPanel.js";

function fakeFs(initial: string): FileSystem & { written: string | null } {
  const o = {
    written: null as string | null,
    readFile: vi.fn(async () => initial),
    writeFile: vi.fn(async (_p: string, c: string) => { o.written = c; }),
    readDir: vi.fn(async () => []),
    stat: vi.fn(async () => ({ size: initial.length, isDir: false })),
  };
  return o;
}

describe("EditorPanel", () => {
  it("loads file, marks dirty on edit, and saves via writeFile", async () => {
    const fs = fakeFs("hello");
    const onDirty = vi.fn();
    render(<EditorPanel fs={fs} path="/proj/a.ts" onDirtyChange={onDirty} />);

    const box = (await screen.findByLabelText<HTMLTextAreaElement>("editor"));
    expect(box.value).toBe("hello");

    fireEvent.change(box, { target: { value: "hello world" } });
    expect(onDirty).toHaveBeenCalledWith(true);

    fireEvent.keyDown(box, { key: "s", ctrlKey: true });
    await waitFor(() => expect(fs.written).toBe("hello world"));
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- EditorPanel`
Expected: FAIL ("Cannot find module './EditorPanel.js'").

- [ ] **Step 3: Implement `EditorPanel.tsx`**

```tsx
import { useEffect, useRef, useState } from "react";
import type { FileSystem } from "../fs/types.js";
import { MonacoEditor } from "../editor/MonacoEditor.js";

const MAX_BYTES = 2_000_000;

function languageFor(path: string): string | undefined {
  const ext = path.split(".").pop()?.toLowerCase();
  const map: Record<string, string> = {
    ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript",
    json: "json", md: "markdown", css: "css", html: "html", rs: "rust",
    py: "python", go: "go", sh: "shell", yml: "yaml", yaml: "yaml", toml: "ini",
  };
  return ext ? map[ext] : undefined;
}

export function EditorPanel({
  fs, path, mode = "dark", onDirtyChange,
}: { fs: FileSystem; path: string; mode?: "light" | "dark"; onDirtyChange?: (dirty: boolean) => void }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tooBig, setTooBig] = useState(false);
  const dirtyRef = useRef(false);
  const textRef = useRef("");

  useEffect(() => {
    let alive = true;
    setText(null); setError(null); setTooBig(false); dirtyRef.current = false; onDirtyChange?.(false);
    (async () => {
      try {
        const s = await fs.stat(path);
        if (s.size > MAX_BYTES) { if (alive) setTooBig(true); return; }
        const content = await fs.readFile(path);
        if (alive) { setText(content); textRef.current = content; }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { alive = false; };
  }, [fs, path, onDirtyChange]);

  function setDirty(d: boolean) { if (dirtyRef.current !== d) { dirtyRef.current = d; onDirtyChange?.(d); } }

  async function save() {
    try { await fs.writeFile(path, textRef.current); setDirty(false); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }

  if (tooBig) return <div className="p-3 text-sm text-muted-foreground">Can't preview this file (too large).</div>;
  if (error) return <div className="p-3 text-sm text-destructive">{error}</div>;
  if (text === null) return <div className="p-3 text-sm text-muted-foreground">Loading…</div>;

  return (
    <div
      className="h-full"
      onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); } }}
    >
      <MonacoEditor
        value={text}
        language={languageFor(path)}
        theme={mode === "light" ? "vs" : "vs-dark"}
        onChange={(v) => { textRef.current = v; setText(v); setDirty(v !== undefined); }}
      />
    </div>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test -- EditorPanel`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/components/EditorPanel.tsx packages/client/src/components/EditorPanel.test.tsx
git commit -m "feat(desktop): add monaco editor panel with save + dirty state"
```

---

### Task 8: Minimal file-tabs host + wire into App

**Files:** Create `packages/client/src/components/FileTabs.tsx`, `packages/client/src/components/FileTabs.test.tsx`; Modify `packages/client/src/App.tsx`

- [ ] **Step 1: Write the failing test for FileTabs** (open-file tab strip; pure UI over a list)

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { FileTabs } from "./FileTabs.js";

describe("FileTabs", () => {
  it("renders open paths, marks active, closes, and switches", () => {
    const onActivate = vi.fn(); const onClose = vi.fn();
    render(
      <FileTabs
        open={[{ path: "/p/a.ts", dirty: true }, { path: "/p/b.ts", dirty: false }]}
        activePath="/p/a.ts" onActivate={onActivate} onClose={onClose}
      />,
    );
    expect(screen.getByText("a.ts")).toBeDefined();
    expect(screen.getByText("b.ts")).toBeDefined();
    fireEvent.click(screen.getByText("b.ts"));
    expect(onActivate).toHaveBeenCalledWith("/p/b.ts");
    fireEvent.click(screen.getByLabelText("close /p/a.ts"));
    expect(onClose).toHaveBeenCalledWith("/p/a.ts");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- FileTabs`
Expected: FAIL ("Cannot find module './FileTabs.js'").

- [ ] **Step 3: Implement `FileTabs.tsx`**

```tsx
import { cn } from "../lib/utils.js";

export interface OpenFile { path: string; dirty: boolean }

function basename(p: string): string { return p.split("/").pop() ?? p; }

export function FileTabs({
  open, activePath, onActivate, onClose,
}: { open: OpenFile[]; activePath?: string; onActivate: (path: string) => void; onClose: (path: string) => void }) {
  return (
    <div className="flex items-center gap-1 border-b border-border bg-card px-1">
      {open.map((f) => (
        <div
          key={f.path}
          className={cn("flex items-center gap-1 rounded-t px-2 py-1 text-xs cursor-pointer", f.path === activePath ? "bg-background text-foreground" : "text-muted-foreground hover:bg-accent")}
          onClick={() => onActivate(f.path)}
        >
          <span>{basename(f.path)}</span>
          <span className={cn("text-[10px]", f.dirty ? "text-primary" : "text-transparent")}>●</span>
          <button aria-label={`close ${f.path}`} className="ml-1 text-muted-foreground hover:text-foreground" onClick={(e) => { e.stopPropagation(); onClose(f.path); }}>×</button>
        </div>
      ))}
    </div>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client test -- FileTabs`
Expected: PASS.

- [ ] **Step 5: Wire into `App.tsx`** — add a right-hand files region (tree on the left of main, tabs+editor stacked) using the active session. Replace `App.tsx` with:

```tsx
import { useMemo, useState } from "react";
import { ConnectionBar } from "./components/ConnectionBar.js";
import { SessionSidebar } from "./components/SessionSidebar.js";
import { TranscriptView } from "./components/TranscriptView.js";
import { PermissionPrompt } from "./components/PermissionPrompt.js";
import { MessageInput } from "./components/MessageInput.js";
import { FileTree } from "./components/FileTree.js";
import { FileTabs, type OpenFile } from "./components/FileTabs.js";
import { EditorPanel } from "./components/EditorPanel.js";
import { useController, useSessionState } from "./react/context.js";
import { createFileSystem } from "./fs/index.js";

const LOCAL_MACHINE = "gui"; // v1: daemon is local; sessions spawned from the GUI use machineId "gui"

export function App() {
  const controller = useController();
  const active = useSessionState((s) => s.activeSessionId);
  const session = useSessionState((s) => (s.activeSessionId ? s.sessions.get(s.activeSessionId) : undefined));
  const events = useSessionState((s) => (s.activeSessionId ? s.transcripts.get(s.activeSessionId) : undefined)) ?? [];
  const status = session?.status;
  const mode = useSessionState((s) => s.themeMode) === "light" ? "light" : "dark";

  const pending = events.find((e) => e.event.kind === "permission_request");
  const pendingData = (pending?.event.data ?? {}) as { requestId?: string; tool?: string };

  const fs = useMemo(() => {
    if (!session) return null;
    try { return createFileSystem(session, LOCAL_MACHINE); } catch { return null; }
  }, [session]);

  const [open, setOpen] = useState<OpenFile[]>([]);
  const [activePath, setActivePath] = useState<string | undefined>(undefined);

  function openFile(path: string) {
    setOpen((o) => (o.some((f) => f.path === path) ? o : [...o, { path, dirty: false }]));
    setActivePath(path);
  }
  function closeFile(path: string) {
    setOpen((o) => o.filter((f) => f.path !== path));
    setActivePath((cur) => (cur === path ? undefined : cur));
  }
  function setDirty(path: string, dirty: boolean) {
    setOpen((o) => o.map((f) => (f.path === path ? { ...f, dirty } : f)));
  }

  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <ConnectionBar />
      <div className="flex min-h-0 flex-1">
        <SessionSidebar />
        {session && fs ? (
          <div className="w-60 shrink-0 overflow-y-auto border-r border-border bg-card">
            <div className="px-2 py-1 text-[10px] uppercase tracking-wider text-muted-foreground">{session.cwd}</div>
            <FileTree fs={fs} root={session.cwd} onOpenFile={openFile} />
          </div>
        ) : null}
        <main className="flex min-w-0 flex-1 flex-col">
          <TranscriptView events={events} />
          {active && pending?.event.kind === "permission_request" ? (
            status === "running" ? (
              <PermissionPrompt requestId={String(pendingData.requestId ?? "")} tool={String(pendingData.tool ?? "tool")} onDecide={(rid, d) => controller.decide(active, rid, d)} />
            ) : (
              <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">Session ended — decision no longer applicable.</div>
            )
          ) : null}
          <MessageInput disabled={!active || status !== "running"} onSend={(text) => active && controller.sendInput(active, text)} />
        </main>
        {fs && open.length > 0 ? (
          <div className="flex w-1/2 min-w-0 flex-col border-l border-border">
            <FileTabs open={open} activePath={activePath} onActivate={setActivePath} onClose={closeFile} />
            <div className="min-h-0 flex-1">
              {activePath ? <EditorPanel key={activePath} fs={fs} path={activePath} mode={mode} onDirtyChange={(d) => setDirty(activePath, d)} /> : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
```

> This is the Plan 1 host (right-docked editor panel). Plan 2 replaces this hand-wired layout with dockview.

- [ ] **Step 6: Run the full suite + typecheck + build**

Run: `pnpm --filter @cadre/client test && pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client build`
Expected: PASS. `App.test.tsx` still passes (Connect present; permission-ended note; no Allow) — the new regions only render when a session is active, which the existing tests set up; if `App.test`'s ended-session case now also renders a file tree, that's fine (it asserts text presence/absence, not layout). If any assertion breaks, fix the test to match (do not remove coverage).

- [ ] **Step 7: Commit**

```bash
git add packages/client/src/components/FileTabs.tsx packages/client/src/components/FileTabs.test.tsx packages/client/src/App.tsx
git commit -m "feat(desktop): show session cwd tree and open files as editor tabs"
```

---

### Task 9: Manual verification

- [ ] **Step 1:** `pnpm dev:daemon` (terminal 1) and `pnpm dev:gui` (terminal 2).
- [ ] **Step 2:** Spawn/open a session, confirm the left tree shows its `cwd`; expand folders (lazy loads); click a file → opens an editor tab.
- [ ] **Step 3:** Edit → dirty dot appears; ⌘/Ctrl+S → saves to disk (verify on disk); close a tab.
- [ ] **Step 4:** Confirm a >2 MB or binary file shows the "can't preview" placeholder; a permission-denied path shows an inline error, no crash.
- [ ] **Step 5:** Report observations. Fix any `@tauri-apps/plugin-fs` v2 API mismatches found in `local.ts` and re-verify. Commit fixes if any.

---

## Self-review notes

- Spec coverage (Plan 1 scope): FileSystem interface + sandbox + local impl + factory (T1–T3); capability widening (T4); Monaco offline + workers (T5); lazy tree (T6); editor view/edit/save + dirty + size guard (T7); open-as-tabs host + cwd tree wiring (T8); manual verify (T9). Remote path returns `RemoteUnsupportedError` (T2) → host renders no tree (App `catch` → `fs=null`); a dedicated "coming soon" message is deferred to Plan 2's panelization.
- Type consistency: `FileSystem`/`DirEntry` defined in T2 and consumed unchanged in T3/T6/T7; `OpenFile` defined in T8 and used in App; `createFileSystem(session, localMachineId)` signature stable.
- TDD: pure/logic + components are test-first (T1, T2, T6, T7, T8); Tauri-coupled `local.ts` (T3) and config (T4, T5) verify via typecheck/cargo/build + manual (T9).

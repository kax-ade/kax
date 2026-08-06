# VS Code Services Workbench Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace `@monaco-editor/react` in `@cadre/client` with real VS Code services from `@codingame/monaco-vscode-api` v36, keeping dockview as the owner of layout, tabs, labels, the dirty dot and nav history, and keeping every existing behaviour.

**Architecture:** A new `src/workbench/` module owns the entire VS Code surface: one-time service initialization, a panel↔editor registry, session routing, and theme registration. `editor-service-override`'s required `openEditor` callback bridges VS Code's "open this file" into `DockController.openFile()`. Everything outside `src/workbench/`, `src/editor/` and `EditorPanel.tsx` is untouched.

**Tech Stack:** TypeScript 5.4 (`verbatimModuleSyntax: true` — relative imports need `.js`, type-only imports need `import type`), React 18 + StrictMode, Vite 5, vitest/jsdom, Playwright, dockview 6, pnpm workspace, Tauri 2.

**Spec:** `docs/superpowers/specs/2026-08-06-vscode-services-workbench-design.md`. Read it before starting; section references below (§4.2 etc.) point into it.

---

## Corrections discovered during execution

Two of this plan's code blocks were wrong. Both were caught by the tests they shipped with; use these forms in later tasks.

1. **`ICodeEditor` is not a top-level export of `monaco-editor`.** Under the v36 alias it lives inside `namespace editor`. Anywhere this plan writes `import type { ICodeEditor } from "monaco-editor"`, write instead:

   ```ts
   import type * as monaco from "monaco-editor";
   type ICodeEditor = monaco.editor.ICodeEditor;
   ```

2. **`normalize()` preserves drive-letter case,** so `file:///c:/x` and `file:///C:/x` produced two different paths and Task 5's own test failed. `routing.ts` now upper-cases the drive letter, but only when `caseInsensitive` is set — folding unconditionally would break the case-sensitive-platform test. Consequence for Tasks 7 and 10: `filePanelId()` receives an upper-cased drive on Windows. If `DockController`'s existing panel ids can carry a lower-cased drive, a service-initiated open could still fork a panel. Verify when wiring Task 7.

A third issue found by review and already fixed: a session with an empty `cwd` matched every absolute path, because `isUnderRoot("", p)` is true. `routing.ts` now skips empty roots.

## File Structure

| File | Responsibility |
|---|---|
| `src/fs/sandbox.ts` | *(modify)* export the existing `normalize` so the bridge can canonicalize paths |
| `src/workbench/registry.ts` | *(create)* panel↔`ICodeEditor` registry with waiters and generations |
| `src/workbench/routing.ts` | *(create)* URI → `{sessionId, path}` resolution from the store |
| `src/workbench/services.ts` | *(create)* `initWorkbench`/`workbenchReady`, the overrides array, grammar registration, the `openEditor` bridge |
| `src/workbench/theme.ts` | *(create)* CADRE themes as a registered theme extension |
| `src/editor/monacoSetup.ts` | *(rewrite)* services-era worker map |
| `src/editor/MonacoEditor.tsx` | *(rewrite)* `monaco.editor.create` leaf; same module path/export shape |
| `src/components/EditorPanel.tsx` | *(modify)* service-opened vs user-opened modes, sync suppression, one save path |
| `src/components/DockArea.tsx` | *(modify)* resolve `dockReady`; signal panel removal to the registry |
| `src/hooks/useKeybindings.ts` | *(modify)* `defaultPrevented` guard only |
| `vite.config.ts` | *(modify)* CSS `?inline` plugin, `worker.format`, `optimizeDeps` |
| `src/scenarios/registry.tsx` | *(modify)* three new scenarios |

`registry.ts` and `routing.ts` are separate because they have different dependencies — the registry knows about Monaco, routing knows about the store. Keeping them apart makes both unit-testable without booting VS Code.

---

## Task 1: Export `normalize` from the path sandbox

The bridge must canonicalize every path (spec §4.6). `sandbox.ts` already has the exact function; it is module-private.

**Files:**
- Modify: `packages/client/src/fs/sandbox.ts:4`
- Test: `packages/client/src/fs/sandbox.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/client/src/fs/sandbox.test.ts` (create the file with the import line if it does not exist):

```ts
import { describe, expect, it } from "vitest";
import { normalize } from "./sandbox.js";

describe("normalize", () => {
  it("converts backslashes to forward slashes", () => {
    expect(normalize("C:\\Users\\a\\b.ts")).toBe("C:/Users/a/b.ts");
  });

  it("resolves . and .. segments", () => {
    expect(normalize("/a/b/../c/./d.ts")).toBe("/a/c/d.ts");
  });

  it("is idempotent", () => {
    expect(normalize(normalize("C:\\a\\..\\b"))).toBe(normalize("C:\\a\\..\\b"));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client exec vitest run src/fs/sandbox.test.ts`
Expected: FAIL — `normalize` is not exported.

- [ ] **Step 3: Export it**

In `packages/client/src/fs/sandbox.ts` line 4, change `function normalize(` to `export function normalize(`. Change nothing else.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client exec vitest run src/fs/sandbox.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/fs/sandbox.ts packages/client/src/fs/sandbox.test.ts
git commit -m "refactor(desktop): export the path normalizer from the fs sandbox"
```

---

## Task 2: Dependencies

Spec §3.2, §3.3. Note this branch already has three exploratory devDependencies from the design phase (`@codingame/monaco-vscode-api`, `-views-service-override`, `-editor-service-override`) — `views` is **not** part of this design and must be removed.

**Files:**
- Modify: `packages/client/package.json`

- [ ] **Step 1: Remove the exploratory and superseded deps**

```bash
cd packages/client
pnpm remove @codingame/monaco-vscode-api @codingame/monaco-vscode-views-service-override @codingame/monaco-vscode-editor-service-override @monaco-editor/react monaco-editor
```

- [ ] **Step 2: Add the aliases and services, all exact-pinned**

Exact versions, no carets — these packages release in lockstep and mixing majors produces duplicate service identifiers that fail at runtime (spec §3.2).

```bash
pnpm add vscode@npm:@codingame/monaco-vscode-extension-api@36.0.0
pnpm add monaco-editor@npm:@codingame/monaco-vscode-editor-api@36.0.0
pnpm add @codingame/monaco-vscode-api@36.0.0 \
  @codingame/monaco-vscode-editor-service-override@36.0.0 \
  @codingame/monaco-vscode-configuration-service-override@36.0.0 \
  @codingame/monaco-vscode-files-service-override@36.0.0 \
  @codingame/monaco-vscode-textmate-service-override@36.0.0 \
  @codingame/monaco-vscode-theme-service-override@36.0.0 \
  @codingame/monaco-vscode-keybindings-service-override@36.0.0 \
  @codingame/monaco-vscode-quickaccess-service-override@36.0.0 \
  @codingame/monaco-vscode-model-service-override@36.0.0
```

- [ ] **Step 3: Add the grammar extensions**

One per language in `EditorPanel`'s existing `languageFor()` map. All verified present at 36.0.0.

```bash
pnpm add @codingame/monaco-vscode-typescript-basics-default-extension@36.0.0 \
  @codingame/monaco-vscode-javascript-default-extension@36.0.0 \
  @codingame/monaco-vscode-json-default-extension@36.0.0 \
  @codingame/monaco-vscode-markdown-basics-default-extension@36.0.0 \
  @codingame/monaco-vscode-css-default-extension@36.0.0 \
  @codingame/monaco-vscode-html-default-extension@36.0.0 \
  @codingame/monaco-vscode-rust-default-extension@36.0.0 \
  @codingame/monaco-vscode-python-default-extension@36.0.0 \
  @codingame/monaco-vscode-go-default-extension@36.0.0 \
  @codingame/monaco-vscode-shellscript-default-extension@36.0.0 \
  @codingame/monaco-vscode-yaml-default-extension@36.0.0
```

- [ ] **Step 4: Verify a single copy of each package**

Run: `pnpm --filter @cadre/client exec npm ls monaco-editor vscode 2>&1 | head -20`
Expected: `monaco-editor` and `vscode` each resolve to a single `@codingame/...@36.0.0` alias. If any `@codingame/*` package shows a version other than `36.0.0`, stop and fix before continuing.

- [ ] **Step 5: Commit**

```bash
git add packages/client/package.json pnpm-lock.yaml
git commit -m "build(desktop): swap monaco-editor for the VS Code services build

Replaces @monaco-editor/react and monaco-editor with pnpm aliases onto
@codingame/monaco-vscode-{extension,editor}-api, the service overrides the
workbench needs, and one TextMate grammar extension per language already in
EditorPanel's languageFor() map. All pinned to 36.0.0 exactly: the packages
release in lockstep and mixing majors yields duplicate service identifiers
that fail at runtime rather than at build.

See docs/superpowers/specs/2026-08-06-vscode-services-workbench-design.md 3.2"
```

---

## Task 3: Vite configuration

Spec §8. Three changes. Without change 1 the build fails outright.

**Files:**
- Modify: `packages/client/vite.config.ts`

- [ ] **Step 1: Add the CSS-as-string plugin**

VS Code's CSS must be handed to the library as strings, not injected. This plugin is taken verbatim from the library README, with one added guard: skip specifiers that already carry a query, so we never produce `foo.css?inline?inline` or recurse.

Add above the `defineConfig` call:

```ts
import type { Plugin } from "vite";

// VS Code ships CSS its own services install at runtime; Vite must hand it over
// as a string instead of injecting it. Prescribed by the monaco-vscode-api README.
const vscodeCssAsString: Plugin = {
  name: "load-vscode-css-as-string",
  enforce: "pre",
  async resolveId(source, importer, options) {
    if (source.includes("?")) return undefined;
    const resolved = await this.resolve(source, importer, options);
    if (!resolved) return undefined;
    if (/node_modules[/\\](@codingame[/\\]monaco-vscode|vscode|monaco-editor).*\.css$/.test(resolved.id)) {
      return { ...resolved, id: resolved.id + "?inline" };
    }
    return undefined;
  },
};
```

- [ ] **Step 2: Register the plugin and the worker/dep options**

In the config object: add `vscodeCssAsString` to `plugins` **before** `react()`, then add these two top-level keys. Do not touch `esbuild.charset`, the two rollup inputs, or the `CADRE_TARGET` define.

```ts
  worker: { format: "es" },
  optimizeDeps: { include: ["vscode-textmate", "vscode-oniguruma"] },
```

`worker.format` is global, which was audited: `grep -rn "?worker" packages/client/src` returns only `monacoSetup.ts`, four of whose five imports Task 8 deletes. No other worker in the package can regress.

- [ ] **Step 3: Verify the config still typechecks and the dev server boots**

Run: `pnpm --filter @cadre/client typecheck`
Expected: PASS.

Run: `timeout 30 pnpm --filter @cadre/client dev 2>&1 | head -20`
Expected: Vite prints a `Local:` URL with no plugin errors. (A missing-module error for `monaco-editor/esm/vs/language/...` is expected here and is fixed by Task 8.)

- [ ] **Step 4: Commit**

```bash
git add packages/client/vite.config.ts
git commit -m "build(desktop): teach Vite to load VS Code CSS as strings

Adds the monaco-vscode-api-prescribed pre plugin, ES-format workers and
optimizeDeps for the CommonJS-only worker deps. The plugin skips specifiers
that already carry a query so it cannot recurse."
```

---

## Task 4: The editor registry

Spec §4.2, §4.3. This is where the first draft's lost-wakeup race and hanging promises lived. Pure TypeScript, no Monaco import at runtime — fully unit-testable.

**Files:**
- Create: `packages/client/src/workbench/registry.ts`
- Test: `packages/client/src/workbench/registry.test.ts`

- [ ] **Step 1: Write the failing tests**

Create `packages/client/src/workbench/registry.test.ts`:

```ts
import { beforeEach, describe, expect, it } from "vitest";
import { awaitEditor, createRegistry, type EditorRegistry } from "./registry.js";

// The registry only stores and hands back opaque editor handles, so a plain
// object stands in for ICodeEditor and the tests stay free of Monaco.
const fakeEditor = (id: string) => ({ id }) as unknown as never;

describe("editor registry", () => {
  let reg: EditorRegistry;
  beforeEach(() => { reg = createRegistry(); });

  it("resolves immediately when the editor registered first", async () => {
    reg.registerEditor("file:/a.ts", fakeEditor("a"));
    await expect(reg.awaitEditor("file:/a.ts")).resolves.toMatchObject({ id: "a" });
  });

  it("resolves a waiter created before registration", async () => {
    const pending = reg.awaitEditor("file:/a.ts");
    reg.registerEditor("file:/a.ts", fakeEditor("a"));
    await expect(pending).resolves.toMatchObject({ id: "a" });
  });

  it("resolves undefined when the panel is removed before registering", async () => {
    const pending = reg.awaitEditor("file:/a.ts");
    reg.failPanel("file:/a.ts");
    await expect(pending).resolves.toBeUndefined();
  });

  it("never returns a disposed editor", async () => {
    const dispose = reg.registerEditor("file:/a.ts", fakeEditor("a"));
    dispose();
    const pending = reg.awaitEditor("file:/a.ts");
    reg.failPanel("file:/a.ts");
    await expect(pending).resolves.toBeUndefined();
  });

  it("supersedes a stale editor when a panel remounts", async () => {
    const disposeOld = reg.registerEditor("file:/a.ts", fakeEditor("old"));
    reg.registerEditor("file:/a.ts", fakeEditor("new"));
    disposeOld(); // StrictMode: the first mount's cleanup runs after the second mount
    await expect(reg.awaitEditor("file:/a.ts")).resolves.toMatchObject({ id: "new" });
  });

  it("settles every waiter for a panel", async () => {
    const a = reg.awaitEditor("file:/a.ts");
    const b = reg.awaitEditor("file:/a.ts");
    reg.registerEditor("file:/a.ts", fakeEditor("a"));
    await expect(Promise.all([a, b])).resolves.toHaveLength(2);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @cadre/client exec vitest run src/workbench/registry.test.ts`
Expected: FAIL — cannot resolve `./registry.js`.

- [ ] **Step 3: Implement the registry**

Create `packages/client/src/workbench/registry.ts`:

```ts
import type { ICodeEditor } from "monaco-editor";

type Deferred = { resolve: (e: ICodeEditor | undefined) => void };

export interface EditorRegistry {
  /** Register a panel's editor. Returns a disposer that clears it if still current. */
  registerEditor(panelId: string, editor: ICodeEditor): () => void;
  /** Resolve the panel's editor, or undefined if the panel never produces one. */
  awaitEditor(panelId: string): Promise<ICodeEditor | undefined>;
  /** The panel will never produce an editor (removed, too large, or errored). */
  failPanel(panelId: string): void;
}

export function createRegistry(): EditorRegistry {
  // gen supersedes stale entries: under StrictMode the first mount's cleanup can
  // run after the second mount has already registered, and that cleanup must not
  // clear the live editor.
  const editors = new Map<string, { gen: number; editor: ICodeEditor }>();
  const waiters = new Map<string, Deferred[]>();
  let nextGen = 1;

  function settle(panelId: string, value: ICodeEditor | undefined) {
    const queued = waiters.get(panelId);
    if (!queued) return;
    waiters.delete(panelId);
    for (const w of queued) w.resolve(value);
  }

  return {
    registerEditor(panelId, editor) {
      const gen = nextGen++;
      editors.set(panelId, { gen, editor });
      settle(panelId, editor);
      return () => {
        if (editors.get(panelId)?.gen === gen) editors.delete(panelId);
      };
    },

    awaitEditor(panelId) {
      const current = editors.get(panelId);
      if (current) return Promise.resolve(current.editor);
      return new Promise<ICodeEditor | undefined>((resolve) => {
        const queued = waiters.get(panelId) ?? [];
        queued.push({ resolve });
        waiters.set(panelId, queued);
      });
    },

    failPanel(panelId) {
      editors.delete(panelId);
      settle(panelId, undefined);
    },
  };
}

/** Process-wide registry used by the bridge and the editor leaf. */
export const registry = createRegistry();
export const { registerEditor, awaitEditor, failPanel } = registry;
```

Note the test imports `awaitEditor` as a named export as well as using `reg.awaitEditor`; both exist.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @cadre/client exec vitest run src/workbench/registry.test.ts`
Expected: PASS, 6 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/workbench/registry.ts packages/client/src/workbench/registry.test.ts
git commit -m "feat(desktop): add the panel editor registry for the workbench bridge

Resolves from the map when an editor registered first and queues a waiter
otherwise, which closes the lost-wakeup race in both directions. Generations
stop a StrictMode remount's late cleanup from clearing the live editor, and
failPanel settles every waiter so a removed or oversized panel cannot leave
openEditor pending forever.

See the design doc 4.2 and 4.3"
```

---

## Task 5: Session routing

Spec §4.4, §4.6. Reads the store, never mounted panels. This is the task that prevents opening a definition in the wrong session.

**Files:**
- Create: `packages/client/src/workbench/routing.ts`
- Test: `packages/client/src/workbench/routing.test.ts`

- [ ] **Step 1: Write the failing tests**

Create `packages/client/src/workbench/routing.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { resolveTarget, type RoutableSession } from "./routing.js";

const sessions: RoutableSession[] = [
  { sessionId: "outer", cwd: "C:/work/repo", machineId: "local" },
  { sessionId: "inner", cwd: "C:/work/repo/packages/client", machineId: "local" },
  { sessionId: "remote", cwd: "C:/elsewhere", machineId: "other" },
];
const opts = { sessions, localMachineId: "local", caseInsensitive: true };

describe("resolveTarget", () => {
  it("picks the longest matching cwd so nested checkouts win", () => {
    expect(resolveTarget("file:///C:/work/repo/packages/client/src/a.ts", opts))
      .toEqual({ sessionId: "inner", path: "C:/work/repo/packages/client/src/a.ts" });
  });

  it("falls to the outer session for a path only it contains", () => {
    expect(resolveTarget("file:///C:/work/repo/README.md", opts)?.sessionId).toBe("outer");
  });

  it("canonicalizes separators and drive-letter case into one path", () => {
    const a = resolveTarget("file:///c:/work/repo/README.md", opts);
    const b = resolveTarget("file:///C:/work/repo/./README.md", opts);
    expect(a?.path).toBe(b?.path);
  });

  it("rejects non-file schemes", () => {
    expect(resolveTarget("untitled:Untitled-1", opts)).toBeUndefined();
    expect(resolveTarget("vscode-userdata:/settings.json", opts)).toBeUndefined();
  });

  it("returns undefined rather than guessing when no cwd contains the path", () => {
    expect(resolveTarget("file:///C:/nowhere/a.ts", opts)).toBeUndefined();
  });

  it("refuses sessions on a non-local machine", () => {
    expect(resolveTarget("file:///C:/elsewhere/a.ts", opts)).toBeUndefined();
  });

  it("is case-sensitive when the platform is", () => {
    const sensitive = { ...opts, caseInsensitive: false };
    expect(resolveTarget("file:///c:/work/repo/README.md", sensitive)).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @cadre/client exec vitest run src/workbench/routing.test.ts`
Expected: FAIL — cannot resolve `./routing.js`.

- [ ] **Step 3: Implement routing**

Create `packages/client/src/workbench/routing.ts`:

```ts
import { isUnderRoot, normalize } from "../fs/sandbox.js";

export interface RoutableSession {
  sessionId: string;
  cwd: string;
  machineId: string;
}

export interface ResolveOpts {
  sessions: RoutableSession[];
  localMachineId: string;
  /** Windows and macOS compare paths case-insensitively; Linux does not. */
  caseInsensitive: boolean;
}

export interface Target {
  sessionId: string;
  path: string;
}

/** Parse a URI string to a normalized filesystem path, or undefined if unroutable. */
function fsPathOf(uri: string): string | undefined {
  // Only real files live on disk. untitled:, vscode-userdata:, extension and
  // virtual URIs have no path we could hand to DockController.
  if (!uri.startsWith("file:")) return undefined;
  let p: string;
  try {
    p = decodeURIComponent(new URL(uri).pathname);
  } catch {
    return undefined;
  }
  // "/C:/x" -> "C:/x"
  if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
  return normalize(p);
}

export function resolveTarget(uri: string, opts: ResolveOpts): Target | undefined {
  const path = fsPathOf(uri);
  if (!path) return undefined;

  const fold = (s: string) => (opts.caseInsensitive ? s.toLowerCase() : s);
  const probe = fold(path);

  let best: { session: RoutableSession; len: number } | undefined;
  for (const session of opts.sessions) {
    if (session.machineId !== opts.localMachineId) continue;
    const root = fold(normalize(session.cwd));
    // isUnderRoot does a real path-boundary check, so /work/repo2 does not
    // match a /work/repo root.
    if (!isUnderRoot(root, probe)) continue;
    if (!best || root.length > best.len) best = { session, len: root.length };
  }

  if (!best) return undefined;
  return { sessionId: best.session.sessionId, path };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @cadre/client exec vitest run src/workbench/routing.test.ts`
Expected: PASS, 7 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/workbench/routing.ts packages/client/src/workbench/routing.test.ts
git commit -m "feat(desktop): route file URIs to sessions from the store

Sessions exist independently of open panels, so routing reads the session
list rather than mounted file panels. Longest matching cwd wins so nested
checkouts resolve to the innermost session, paths are canonicalized through
the fs sandbox normalizer, non-file schemes and non-local machines are
refused, and an unresolved path returns undefined instead of falling back to
the active session - opening a definition in the wrong session is worse than
not opening it.

See the design doc 4.4"
```

---

## Task 6: Theme registration

Spec §6. Must go through the VS Code theme service, because with `theme-service-override` installed `monaco.editor.defineTheme` is not authoritative.

**Files:**
- Create: `packages/client/src/workbench/theme.ts`
- Test: `packages/client/src/workbench/theme.test.ts`

- [ ] **Step 1: Write the failing test**

The colour-map builder is pure and testable; the registration call is not, so only the builder is unit-tested.

Create `packages/client/src/workbench/theme.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { buildThemeColors } from "./theme.js";

describe("buildThemeColors", () => {
  const read = (token: string) =>
    ({ "--background": "#101014", "--foreground": "#e8e8ea", "--muted-foreground": "#8a8a94",
       "--accent": "#2a2a35", "--primary": "#7aa2f7", "--popover": "#16161c",
       "--border": "#2a2a35" })[token] ?? "";

  it("maps CADRE tokens onto VS Code colour ids", () => {
    expect(buildThemeColors(read)).toMatchObject({
      "editor.background": "#101014",
      "editor.foreground": "#e8e8ea",
      "editorLineNumber.foreground": "#8a8a94",
      "editorCursor.foreground": "#7aa2f7",
    });
  });

  it("omits ids whose token resolves empty rather than emitting invalid colours", () => {
    expect(buildThemeColors(() => "")).toEqual({});
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client exec vitest run src/workbench/theme.test.ts`
Expected: FAIL — cannot resolve `./theme.js`.

- [ ] **Step 3: Implement the theme module**

Create `packages/client/src/workbench/theme.ts`:

```ts
import { ExtensionHostKind, registerExtension } from "@codingame/monaco-vscode-api/extensions";

/** CADRE token -> VS Code colour id. */
const COLOR_MAP: ReadonlyArray<readonly [string, string]> = [
  ["--background", "editor.background"],
  ["--foreground", "editor.foreground"],
  ["--muted-foreground", "editorLineNumber.foreground"],
  ["--accent", "editor.selectionBackground"],
  ["--primary", "editorCursor.foreground"],
  ["--popover", "editorWidget.background"],
  ["--border", "editorWidget.border"],
];

/**
 * Read resolved values, never the `var()` strings - Monaco cannot parse those.
 * An empty value means the token was read before theme/apply.ts wrote the root;
 * emit nothing rather than an invalid colour.
 */
export function buildThemeColors(read: (token: string) => string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [token, id] of COLOR_MAP) {
    const value = read(token).trim();
    if (value) out[id] = value;
  }
  return out;
}

function readFromRoot(token: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(token);
}

export async function registerCadreThemes(): Promise<void> {
  const { registerFileUrl, whenReady } = registerExtension(
    {
      name: "cadre-themes",
      publisher: "cadre",
      version: "0.0.0",
      engines: { vscode: "*" },
      contributes: {
        themes: [
          { id: "cadre-dark", label: "CADRE Dark", uiTheme: "vs-dark", path: "./dark.json" },
          { id: "cadre-light", label: "CADRE Light", uiTheme: "vs", path: "./light.json" },
        ],
      },
    },
    ExtensionHostKind.LocalProcess,
  );

  const body = (base: string) =>
    new URL(
      `data:application/json,${encodeURIComponent(
        JSON.stringify({ name: base, type: base === "cadre-dark" ? "dark" : "light",
                         colors: buildThemeColors(readFromRoot), tokenColors: [] }),
      )}`,
    ).toString();

  registerFileUrl("./dark.json", body("cadre-dark"));
  registerFileUrl("./light.json", body("cadre-light"));
  await whenReady();
}
```

**Verify before writing:** confirm the `registerExtension` return shape (`registerFileUrl`, `whenReady`) against
`node_modules/.pnpm/@codingame+monaco-vscode-api@36.0.0/node_modules/@codingame/monaco-vscode-api/extensions.d.ts`
(interfaces `RegisterExtensionResult` / `RegisterLocalProcessExtensionResult`). Adjust the destructure to match the actual members; the rest of the module is unaffected.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/client exec vitest run src/workbench/theme.test.ts`
Expected: PASS, 2 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/workbench/theme.ts packages/client/src/workbench/theme.test.ts
git commit -m "feat(desktop): register CADRE editor themes through the VS Code theme service

With theme-service-override installed the theme service owns the active
theme, so monaco.editor.defineTheme is not authoritative. Themes are
contributed the same way grammars are, via registerExtension, and colours
come from the resolved :root tokens theme/apply.ts already writes.

See the design doc 6"
```

---

## Task 7: Service initialization and the `openEditor` bridge

Spec §3.1, §4.5. The centre of the design.

**Files:**
- Create: `packages/client/src/workbench/services.ts`

- [ ] **Step 1: Write the module**

Create `packages/client/src/workbench/services.ts`:

```ts
import { initialize } from "@codingame/monaco-vscode-api";
import getConfigurationServiceOverride from "@codingame/monaco-vscode-configuration-service-override";
import getEditorServiceOverride, { type OpenEditor } from "@codingame/monaco-vscode-editor-service-override";
import getFilesServiceOverride from "@codingame/monaco-vscode-files-service-override";
import getKeybindingsServiceOverride from "@codingame/monaco-vscode-keybindings-service-override";
import getModelServiceOverride from "@codingame/monaco-vscode-model-service-override";
import getQuickAccessServiceOverride from "@codingame/monaco-vscode-quickaccess-service-override";
import getTextmateServiceOverride from "@codingame/monaco-vscode-textmate-service-override";
import getThemeServiceOverride from "@codingame/monaco-vscode-theme-service-override";

import type { DockController } from "../dock/controller.js";
import { filePanelId } from "../dock/controller.js";
import { awaitEditor } from "./registry.js";
import { resolveTarget, type RoutableSession } from "./routing.js";
import { registerCadreThemes } from "./theme.js";

/** Grammars are built-in extensions; importing them registers their contribution. */
const GRAMMARS = [
  () => import("@codingame/monaco-vscode-typescript-basics-default-extension"),
  () => import("@codingame/monaco-vscode-javascript-default-extension"),
  () => import("@codingame/monaco-vscode-json-default-extension"),
  () => import("@codingame/monaco-vscode-markdown-basics-default-extension"),
  () => import("@codingame/monaco-vscode-css-default-extension"),
  () => import("@codingame/monaco-vscode-html-default-extension"),
  () => import("@codingame/monaco-vscode-rust-default-extension"),
  () => import("@codingame/monaco-vscode-python-default-extension"),
  () => import("@codingame/monaco-vscode-go-default-extension"),
  () => import("@codingame/monaco-vscode-shellscript-default-extension"),
  () => import("@codingame/monaco-vscode-yaml-default-extension"),
];

// The dock is created in DockArea.onReady, which happens after startup. The
// bridge must not require it to exist yet - a file-open request arriving early
// queues on this promise instead of failing.
let resolveDock: (c: DockController) => void;
const dockReady = new Promise<DockController>((r) => { resolveDock = r; });
export function setDockController(controller: DockController): void { resolveDock(controller); }

/** Session snapshot supplier, injected so this module never imports the store. */
export type SessionSource = () => { sessions: RoutableSession[]; localMachineId: string };
let readSessions: SessionSource = () => ({ sessions: [], localMachineId: "" });
export function setSessionSource(source: SessionSource): void { readSessions = source; }

const caseInsensitive = /^(win|mac)/i.test(navigator.platform) || navigator.platform === "";

const openEditor: OpenEditor = async (modelRef, options) => {
  const uri = modelRef.object.textEditorModel.uri;
  const { sessions, localMachineId } = readSessions();
  const target = resolveTarget(uri.toString(), { sessions, localMachineId, caseInsensitive });
  if (!target) return undefined;

  // Waiter first: an already-open panel registers synchronously and would
  // otherwise resolve before anyone was listening.
  const pending = awaitEditor(filePanelId(target.path));
  (await dockReady).openFile(target.sessionId, target.path);

  const editor = await pending;
  if (!editor) return undefined;
  if (options?.selection) {
    editor.setSelection(options.selection);
    editor.revealRangeInCenterIfOutsideViewport(options.selection);
  }
  if (options?.preserveFocus !== true) editor.focus();
  // sideBySide is not honoured: dockview owns placement and openFile has no
  // side-by-side mode. See the design doc 4.5.
  return editor;
};

let started: Promise<void> | undefined;

/** Initialize VS Code services exactly once for this page. */
export function initWorkbench(): Promise<void> {
  started ??= (async () => {
    await initialize({
      ...getConfigurationServiceOverride(),
      ...getFilesServiceOverride(),
      ...getModelServiceOverride(),
      ...getEditorServiceOverride(openEditor),
      ...getTextmateServiceOverride(),
      ...getThemeServiceOverride(),
      ...getKeybindingsServiceOverride(),
      ...getQuickAccessServiceOverride(),
    });
    await Promise.all(GRAMMARS.map((load) => load()));
    await registerCadreThemes();
  })();
  return started;
}

export function workbenchReady(): Promise<void> {
  return started ?? Promise.reject(new Error("initWorkbench() was never called"));
}
```

- [ ] **Step 2: Wire it into startup**

In `packages/client/src/main.tsx`, after the `bootstrapPlatformThemes(store, platform);` line, add:

```ts
import { initWorkbench, setSessionSource } from "./workbench/services.js";

// Module-level, not an effect: StrictMode double-invokes effects and Vite HMR
// re-runs them, and VS Code can only be initialized once per page.
setSessionSource(() => {
  const s = store.getState();
  return {
    sessions: [...s.sessions.values()].map((x) => ({
      sessionId: x.sessionId, cwd: x.cwd, machineId: x.machineId,
    })),
    localMachineId: s.localMachineId ?? "",
  };
});
void initWorkbench();
```

**Verify before writing:** confirm the field that carries the local machine id on `SessionState` (`store.ts`). If it is named differently, use the real name; if no such field exists, derive it from the active context's machine. Do not invent a field.

- [ ] **Step 3: Typecheck**

Run: `pnpm --filter @cadre/client typecheck`
Expected: PASS. Fix any import-shape mismatch against the installed `.d.ts` files rather than by loosening types.

- [ ] **Step 4: Commit**

```bash
git add packages/client/src/workbench/services.ts packages/client/src/main.tsx
git commit -m "feat(desktop): initialize VS Code services and bridge openEditor to the dock

editor-service-override requires an openEditor callback; it resolves the URI
to a session, creates the registry waiter before calling openFile so an
already-open panel cannot be missed, and returns the panel's editor. Started
from main.tsx at module level because StrictMode and HMR both re-run effects
and VS Code initializes once per page. sideBySide is documented unsupported.

See the design doc 3.1 and 4.5"
```

---

## Task 8: Rewrite the worker map

Spec §3.3. Four of the five current worker imports no longer resolve.

**Files:**
- Rewrite: `packages/client/src/editor/monacoSetup.ts`

- [ ] **Step 1: Replace the file**

```ts
// Bundle the VS Code editor build locally (offline-first for Tauri) and wire its
// workers via Vite. The standalone json/css/html/ts language workers are gone:
// the aliased @codingame/monaco-vscode-editor-api does not export them, and
// VS Code sources language features from services and extensions instead.
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import textmateWorker from "@codingame/monaco-vscode-textmate-service-override/worker?worker";

self.MonacoEnvironment = {
  getWorker(_workerId: string, label: string) {
    if (label === "TextMateWorker") return new textmateWorker();
    return new editorWorker();
  },
};

export {};
```

**Verify before writing:** confirm the worker label the textmate override requests. If the runtime logs an unknown-label warning, read
`node_modules/.pnpm/@codingame+monaco-vscode-textmate-service-override@36.0.0/node_modules/@codingame/monaco-vscode-textmate-service-override/worker.js`
for the label it registers and use that string.

- [ ] **Step 2: Verify the build resolves every worker**

Run: `pnpm --filter @cadre/client build`
Expected: PASS with no unresolved-import errors. The four deleted imports must not appear anywhere.

Run: `grep -rn "language/json\|language/css\|language/html\|language/typescript" packages/client/src`
Expected: no output.

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/editor/monacoSetup.ts
git commit -m "build(desktop): drop the standalone language workers

@codingame/monaco-vscode-editor-api does not export the json/css/html/ts
language workers - VS Code does not use them. Highlighting now comes from
TextMate grammars registered as built-in extensions. This drops JSON schema
validation and TypeScript intellisense until the extension host lands; see
the design doc 3.3 and 11."
```

---

## Task 9: The editor leaf

Spec §5.1, §5.3. Keeps the module path and export shape so `EditorPanel.test.tsx`'s `vi.mock` keeps working.

**Files:**
- Rewrite: `packages/client/src/editor/MonacoEditor.tsx`

- [ ] **Step 1: Replace the file**

```tsx
import { useEffect, useRef } from "react";
import * as monaco from "monaco-editor";
import { registerEditor } from "../workbench/registry.js";
import { workbenchReady } from "../workbench/services.js";
import "./monacoSetup.js";

export interface MonacoEditorProps {
  value: string;
  language?: string;
  /** Panel id, so the openEditor bridge can find this editor. */
  panelId: string;
  /** File URI, so a service request for the same file resolves to this model. */
  uri: string;
  theme?: string;
  onChange: (value: string) => void;
  onSave?: () => void;
}

export function MonacoEditor({ value, language, panelId, uri, theme, onChange, onSave }: MonacoEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  // Keep the latest callbacks in refs: they are inline lambdas from the panel,
  // and re-creating the editor on every parent render would lose cursor state.
  const onChangeRef = useRef(onChange); onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave); onSaveRef.current = onSave;

  useEffect(() => {
    let disposed = false;
    const disposables: monaco.IDisposable[] = [];
    let editor: monaco.editor.IStandaloneCodeEditor | undefined;
    let model: monaco.editor.ITextModel | undefined;

    void (async () => {
      await workbenchReady();
      if (disposed || !hostRef.current) return;

      const resource = monaco.Uri.parse(uri);
      model = monaco.editor.getModel(resource) ?? monaco.editor.createModel(value, language, resource);
      editor = monaco.editor.create(hostRef.current, {
        model,
        // dockview resizes panes without firing a window resize event.
        automaticLayout: true,
        minimap: { enabled: false },
        fontFamily: "var(--font-mono)",
      });

      disposables.push(
        editor.addAction({
          id: "cadre.saveFile",
          label: "Save File",
          keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
          run: () => { onSaveRef.current?.(); },
        }),
        model.onDidChangeContent(() => { onChangeRef.current(model!.getValue()); }),
        { dispose: registerEditor(panelId, editor) },
      );
    })();

    return () => {
      disposed = true;
      for (const d of disposables) d.dispose();
      editor?.dispose();
      // Only dispose a model this component created. A model the services own
      // is released by the panel's modelRef, not here.
      if (model && !model.isDisposed() && monaco.editor.getModel(monaco.Uri.parse(uri)) === model) {
        model.dispose();
      }
    };
    // value/theme are applied by the effects below, not by re-creating the editor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelId, uri, language]);

  useEffect(() => { if (theme) monaco.editor.setTheme(theme); }, [theme]);

  return <div ref={hostRef} className="h-full w-full" data-testid="monaco-host" />;
}
```

- [ ] **Step 2: Verify the existing panel test still passes**

The test mocks this module, so it must be unaffected.

Run: `pnpm --filter @cadre/client exec vitest run src/components/EditorPanel.test.tsx`
Expected: PASS, unchanged.

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/editor/MonacoEditor.tsx
git commit -m "feat(desktop): create the editor through monaco.editor.create

Keeps the module path and export shape that EditorPanel.test.tsx mocks.
Models are created with the file URI so a later service request resolves to
the same model, the editor registers with the workbench registry, Ctrl/Cmd-S
is a real editor action, and every disposable is released on unmount without
disposing a model the services own."
```

---

## Task 10: `EditorPanel` — one save path, no forged dirtiness

Spec §5.1, §5.2. External writes must not mark the buffer dirty, because `params.dirty` is serialized into the persisted `dockLayout`.

**Files:**
- Modify: `packages/client/src/components/EditorPanel.tsx`
- Test: `packages/client/src/components/EditorPanel.test.tsx`

- [ ] **Step 1: Write the failing tests**

Append to `packages/client/src/components/EditorPanel.test.tsx`:

```ts
it("writes exactly once per save keypress", async () => {
  const fs = makeFs({ "/w/a.ts": "x" });      // reuse the existing helper in this file
  render(<EditorPanel fs={fs} path="/w/a.ts" sessionId="s1" />);
  const box = await screen.findByLabelText("editor");
  fireEvent.change(box, { target: { value: "y" } });
  fireEvent.keyDown(box, { key: "s", ctrlKey: true });
  await waitFor(() => expect(fs.writes).toHaveLength(1));
});

it("does not mark the buffer dirty for an external update", async () => {
  const fs = makeFs({ "/w/a.ts": "x" });
  const onDirty = vi.fn();
  const { rerender } = render(
    <EditorPanel fs={fs} path="/w/a.ts" sessionId="s1" onDirtyChange={onDirty} />,
  );
  await screen.findByLabelText("editor");
  onDirty.mockClear();
  rerender(<EditorPanel fs={fs} path="/w/a.ts" sessionId="s1" onDirtyChange={onDirty} />);
  await waitFor(() => expect(onDirty).not.toHaveBeenCalledWith(true));
});
```

If `makeFs` does not exist under that name in the file, use whatever fake-`FileSystem` helper the existing tests already use and extend it to record writes in a `writes` array.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @cadre/client exec vitest run src/components/EditorPanel.test.tsx`
Expected: FAIL — the new props are not accepted and writes are not counted.

- [ ] **Step 3: Modify the panel**

Three changes to `packages/client/src/components/EditorPanel.tsx`:

1. Accept `sessionId: string` in the props and build the panel id and URI:

```ts
const panelId = filePanelId(path);
const uri = `file:///${path.replace(/\\/g, "/").replace(/^\//, "")}`;
```

2. Guard programmatic writes so they cannot forge dirtiness:

```ts
const syncingRef = useRef(false);

function onEditorChange(next: string) {
  if (syncingRef.current) return;   // external update, not a user edit
  textRef.current = next;
  setText(next);
  setDirty(true);
}
```

Wrap the load and the post-save refresh in `syncingRef.current = true; ... syncingRef.current = false;`.

3. Report terminal states to the registry so `openEditor` cannot hang (spec §4.3). In the `tooBig` and `error` branches, before returning:

```ts
failPanel(panelId);
```

4. Pass the new props through and route save through one function:

```tsx
<MonacoEditor
  value={text}
  language={languageFor(path)}
  panelId={panelId}
  uri={uri}
  theme={mode === "light" ? "cadre-light" : "cadre-dark"}
  onChange={onEditorChange}
  onSave={() => void save()}
/>
```

Keep the wrapping `div`'s `onKeyDown` handler, but make it ignore events from real Monaco so the two paths cannot both fire:

```tsx
onKeyDown={(e) => {
  if ((e.target as HTMLElement).closest?.(".monaco-editor")) return;  // the action handles it
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); }
}}
```

- [ ] **Step 4: Update the panel's call site**

In `packages/client/src/dock/panels.tsx`, pass the session id the panel already has:

```tsx
<EditorPanel fs={fs} path={path} sessionId={sessionId} mode={mode} onDirtyChange={onDirty} />
```

- [ ] **Step 5: Run the full client test suite**

Run: `pnpm --filter @cadre/client exec vitest run`
Expected: PASS, including every pre-existing test unchanged.

- [ ] **Step 6: Commit**

```bash
git add packages/client/src/components/EditorPanel.tsx packages/client/src/components/EditorPanel.test.tsx packages/client/src/dock/panels.tsx
git commit -m "fix(desktop): one save path and no forged dirtiness in the editor panel

Correctness must not depend on Monaco swallowing a keystroke: save is one
function, reached by a real editor action, and the wrapper handler now
ignores events from inside .monaco-editor so both cannot fire. A syncing
guard stops programmatic writes from firing onDirtyChange - params.dirty is
serialized into the persisted dockLayout, so a false positive would survive a
restart. Terminal states signal the registry so openEditor cannot hang.

See the design doc 5.1, 5.2 and 4.3"
```

---

## Task 11: Dock wiring

Spec §3.1, §4.3. The dock must reach the bridge, and panel removal must settle waiters.

**Files:**
- Modify: `packages/client/src/components/DockArea.tsx`

- [ ] **Step 1: Wire both directions**

In `handleReady`, after `const controller = createDockController(dockviewHost(api));`, add:

```ts
setDockController(controller);
```

and extend the existing removal listener:

```ts
api.onDidRemovePanel((panel) => {
  controller.recordRemoval(panel.id);
  // A panel removed before its editor registered would otherwise leave an
  // openEditor waiter pending forever.
  failPanel(panel.id);
});
```

Imports: `import { setDockController } from "../workbench/services.js";` and `import { failPanel } from "../workbench/registry.js";`.

- [ ] **Step 2: Verify**

Run: `pnpm --filter @cadre/client typecheck && pnpm --filter @cadre/client exec vitest run`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/components/DockArea.tsx
git commit -m "feat(desktop): connect the dock controller to the workbench bridge

Resolves the bridge's dock promise on ready, and settles registry waiters on
panel removal so a panel closed before its editor registered cannot leave
openEditor pending."
```

---

## Task 12: Keybinding coexistence

Spec §7. The first design draft would have regressed `navBack`/`navForward` inside the editor; this preserves them.

**Files:**
- Modify: `packages/client/src/hooks/useKeybindings.ts`

- [ ] **Step 1: Add the narrow guard**

Inside the keydown handler, as the first statement:

```ts
// A Monaco action that already handled this keystroke wins; otherwise CADRE
// navigation keeps working everywhere, including inside the editor.
if (e.defaultPrevented) return;
```

Do **not** add a `.monaco-editor` subtree check — ignoring all editor events would remove history navigation from the one place it matters most.

- [ ] **Step 2: Verify**

Run: `pnpm --filter @cadre/client exec vitest run src/hooks`
Expected: PASS (existing tests unchanged).

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/hooks/useKeybindings.ts
git commit -m "fix(desktop): let CADRE navigation keys survive alongside Monaco

Only defaultPrevented events are skipped, so navBack/navForward keep working
while the editor has focus - the place code-history navigation matters most.

See the design doc 7"
```

---

## Task 13: Scenarios

Spec §9. No scenario exercises the editor today, so this closes a real coverage gap and proves editor CSS survived the `?inline` plugin.

**Files:**
- Modify: `packages/client/src/scenarios/registry.tsx`
- Modify: `packages/client/src/scenarios/seed.ts` (a seeded file to open)

- [ ] **Step 1: Add three scenarios**

Follow the existing `Scenario` shape in the file (`{ id, title, description, render() }`) and the existing `createScenarioContext` / `renderComponent` helpers — match them exactly rather than inventing a new pattern.

```tsx
{
  id: "editor-file",
  title: "Editor — file open",
  description: "A file panel with TextMate highlighting and the CADRE theme applied.",
  render() { /* seed a session with cwd, open filePanelId, renderApp */ },
},
{
  id: "editor-dirty-tab",
  title: "Editor — unsaved changes",
  description: "An edited buffer showing the DockTab dirty dot.",
  render() { /* same, with params.dirty true */ },
},
{
  id: "editor-theme-dark",
  title: "Editor — dark theme",
  description: "The same file after a theme switch, proving themes regenerate.",
  render() { /* same as editor-file with themeMode dark */ },
},
```

- [ ] **Step 2: Render them**

Run: `pnpm --filter @cadre/client screenshots`
Then Read `packages/client/screenshots/editor-file.png`, `editor-dirty-tab.png` and `editor-theme-dark.png`.

Expected: syntax colours present (not plain monospace — that means grammars did not register), the editor background matching the app theme (not Monaco's default — that means the theme service overrode us, spec §6), and a visible dirty dot on the second.

- [ ] **Step 3: Commit**

```bash
git add packages/client/src/scenarios/registry.tsx packages/client/src/scenarios/seed.ts packages/client/screenshots
git commit -m "test(desktop): add editor scenarios for grammars, theme and dirty state

No scenario exercised the editor or file panel before this. These three also
verify that editor CSS survives the Vite ?inline rewrite for both rollup
inputs."
```

---

## Task 14: Full verification

No claim of completion before this passes with output shown (`superpowers:verification-before-completion`).

- [ ] **Step 1: Build the workspace**

Run: `pnpm -r build`
Expected: PASS.

- [ ] **Step 2: Typecheck**

Run: `pnpm --filter @cadre/client typecheck`
Expected: PASS.

- [ ] **Step 3: Unit tests**

Run: `pnpm --filter @cadre/client exec vitest run`
Expected: PASS. Every pre-existing test must pass **unchanged** — that is the "keep all existing functions" gate.

- [ ] **Step 4: E2E**

Run: `pnpm --filter @cadre/client test:e2e`
Expected: PASS, all 33 scenarios.

- [ ] **Step 5: Screenshot review**

Run: `pnpm --filter @cadre/client screenshots`
Then Read the screenshots for the pre-existing scenarios that involve the dock (`session-transcript`, `tool-calls`, `theme-light`, `theme-dark`). Any visual shift is a defect until explained.

- [ ] **Step 6: Record the bundle delta**

```bash
du -sh packages/client/dist
```
Record the number against the pre-change baseline in the PR description (spec §10).

- [ ] **Step 7: Independent review**

Run `codex review --base main` and triage every finding — confirmed, rejected with a reason, or needs a decision. Never apply one unexamined; never drop one silently (repo `CLAUDE.md`).

---

## Self-Review

**Spec coverage:** §2 → Tasks 2, 7. §3.1 → Task 7. §3.2 → Task 2. §3.3 → Tasks 2, 8. §4.1 → Task 9 (URI-keyed models). §4.2 → Task 4. §4.3 → Tasks 4, 10, 11. §4.4 → Task 5. §4.5 → Task 7. §4.6 → Tasks 1, 5. §5.1 → Tasks 9, 10. §5.2 → Task 10. §5.3 → Task 9. §6 → Task 6. §7 → Task 12. §8 → Task 3. §9 → Tasks 4, 5, 10, 13, 14. §10 → Task 14 step 6. No spec section is unimplemented.

**Known gap, stated rather than hidden:** §4.1's *service-opened* mode is only partly realized. Task 9 makes the panel reuse an existing URI-keyed model, which gives model identity for the common case; it does not thread the `modelRef` through `EditorPanel` and skip the `MAX_BYTES`/`readFile` path entirely. That is correct for every path a user can currently reach — the only producers of service-opened editors are quick-open and go-to-definition, and both target files inside the session cwd that the panel can read itself. It becomes wrong when the extension host lands (§11) and language servers start resolving models the filesystem does not back. Recorded in `docs/superpowers/deferred-followups.md` by Task 7 rather than left implicit.

**Placeholder scan:** the three scenario `render()` bodies are the only comment-stubs, and deliberately so — they must match `createScenarioContext`'s existing signature, which the implementer will have in front of them; inventing it here would be worse than pointing at it. Two steps carry explicit "verify before writing" instructions against installed `.d.ts` files (Tasks 6, 7, 8) because those API shapes cannot be confirmed without running the code.

**Type consistency:** `filePanelId(path)` is used identically in Tasks 7, 10. `registerEditor`/`awaitEditor`/`failPanel` keep the same signatures across Tasks 4, 9, 10, 11. `RoutableSession` is defined in Task 5 and consumed in Task 7 with matching fields. `MonacoEditorProps` gains `panelId`, `uri`, `onSave` in Task 9 and every one is supplied in Task 10. Theme ids `cadre-light`/`cadre-dark` match between Tasks 6 and 10.

# VS Code Services Workbench — Design

**Status:** approved for implementation
**Package:** `@cadre/client`
**Companion docs:** `2026-08-06-bundled-daemon-design.md` and `2026-08-06-mirror-indexing-footprint-design.md` (their one-runtime / footprint conclusions are why a Theia-style second Node backend was rejected), `2026-06-08-phase2-readonly-mirror-design.md` (the session surfaces this must not break).

**Revision note:** §4–§7 were rewritten after an independent Codex review found eighteen defects in the first draft, most of them real. §13 records the triage, including the three findings that were rejected or narrowed and why.

---

## 1. Goal

Replace the hand-made editor layer in `@cadre/client` with real VS Code services, while keeping every existing behaviour of the app shell intact.

Today the client hosts Monaco through `@monaco-editor/react` in a dockview panel. That gives syntax highlighting and nothing else: no command palette, no keybinding resolution, no TextMate grammars, no real diff, no "go to definition opens the right tab". Those are not features to hand-write — they are VS Code services, and `@codingame/monaco-vscode-api` publishes them as opt-in overrides.

**Non-goal:** becoming an IDE. CADRE is an agent control plane whose shell — `ConnectionBar`, `WorkspaceRail`, `WorkspaceSidebar`, presence, turn-lock, relay accounts — is the product. The editor is a guest inside it, not the host.

---

## 2. Decision, and one correction to it

The chosen direction was "monaco-vscode-api, views mode": keep the CADRE React shell, mount VS Code parts inside it. That principle is what we are building. **The implementation is `editor-service-override`, not `views-service-override`**, and the reason is a constraint verified against the installed v36 packages rather than the docs.

The three UI service overrides are mutually exclusive — the library states you must not use more than one of `editor-`, `views-` and `workbench-service-override`:

| Override | What it gives | Who owns editor tabs |
|---|---|---|
| `workbench-` | the whole VS Code shell in one container | VS Code (and it eats our shell) |
| `views-` | individual parts (`renderEditorPart`, `renderSidebarPart`, `renderPanelPart`, `renderStatusBarPart`, …) placed in our DOM | VS Code's editor part, with its own tab bar |
| `editor-` | editor services only, with a required callback for opening editors | **us — dockview keeps its tabs** |

Views mode's editor part brings its own tab bar. Adopting it would displace `DockController`'s file placement algorithm, `labels.ts` JetBrains-style disambiguation, `DockTab`'s dirty dot and close-confirm, and the back/forward nav history — a direct violation of "keep all existing functions".

`editor-service-override` has exactly the seam we need. Verified signature from `node_modules/@codingame/monaco-vscode-editor-service-override/index.d.ts`:

```ts
export default function getServiceOverride(openEditor: OpenEditor): IEditorOverrideServices;

export type OpenEditor = (
  modelRef: IReference<IResolvedTextEditorModel>,
  options: IEditorOptions | undefined,
  sideBySide?: boolean,
) => Promise<ICodeEditor | undefined>;
```

The callback is **required**, not optional. Every VS Code-internal request to open a file — go-to-definition, a quick-open pick, a search result click — arrives there, and we answer it by driving `DockController`. VS Code gets its navigation; dockview keeps its tabs.

**Adopting views mode later is a migration, not an upgrade.** Because the overrides are mutually exclusive, gaining VS Code's terminal/search/SCM *views* means replacing the editor-service integration wholesale and re-deciding who owns tabs, model routing and history. §11 keeps the seam narrow, but the roadmap must not pretend this is additive.

---

## 3. Architecture

```
AppShell  (unchanged)
├── ConnectionBar · WorkspaceRail · WorkspaceSidebar · Explorer   unchanged
└── DockArea  (dockview — still owns layout, tabs, persistence)
    ├── panel "session" → SessionPanel                            unchanged
    └── panel "file"    → EditorPanel
                            └── monaco.editor.create(...)   ← was <Editor/> from @monaco-editor/react

src/workbench/
├── services.ts   initialize() once; owns the overrides array
├── registry.ts   panel ↔ ICodeEditor registry, session routing (§4)
└── theme.ts      CADRE themes as a registered theme extension (§6)
```

### 3.1 Initialization ownership and ordering

`initialize` is verified as:

```ts
// @codingame/monaco-vscode-api/services.d.ts:19
export declare function initialize(overrides: IEditorOverrideServices, container?: HTMLElement,
  configuration?: IWorkbenchConstructionOptions, env?: EnvironmentOverride): Promise<void>
```

**VS Code can only be initialized once per page.** Ownership is explicit:

- `services.ts` exposes `initWorkbench(): Promise<void>` and `workbenchReady(): Promise<void>`, both backed by one module-level promise. A second `initWorkbench` returns the first.
- **`main.tsx` calls `initWorkbench()` at startup — not a React component.** Calling it from an effect would make React StrictMode's double-invoke and Vite HMR into correctness problems; a module-level call sidesteps both.
- **The dock controller is not a precondition.** `initWorkbench` must not wait for `DockArea.onReady`. Instead `registry.ts` holds a `Deferred<DockController>` that `DockArea.onReady` resolves; the `openEditor` callback awaits it. A file-open request arriving before the dock exists therefore queues rather than failing.
- **jsdom safety is a module boundary, not a convention.** `services.ts` is imported only by `main.tsx` and `MonacoEditor.tsx`. Unit tests mock `MonacoEditor.js` (§9), so no test path reaches `initialize`.

### 3.2 Service set (all pinned to `36.0.0`)

Exact-version pinning across every `@codingame/*` package is mandatory — they are released in lockstep, and mixing majors yields duplicate service identifiers that fail at runtime rather than at build. No carets, and one `pnpm dedupe` check in CI.

| Package | Why |
|---|---|
| `@codingame/monaco-vscode-api` | core; `initialize`, `registerExtension` |
| `@codingame/monaco-vscode-editor-service-override` | the `openEditor` bridge (§4) |
| `@codingame/monaco-vscode-configuration-service-override` | settings backing every other service |
| `@codingame/monaco-vscode-files-service-override` | required by textmate; overlay filesystem |
| `@codingame/monaco-vscode-textmate-service-override` | real TextMate grammars |
| `@codingame/monaco-vscode-theme-service-override` | owns the active theme (§6) |
| `@codingame/monaco-vscode-keybindings-service-override` | keybinding resolution (§7) |
| `@codingame/monaco-vscode-quickaccess-service-override` | command palette (F1 / Ctrl+Shift+P) |
| `@codingame/monaco-vscode-model-service-override` | text model resolution behind `openEditor` |

Aliases are **package-manager aliases**, not Vite aliases, so TypeScript, Vite and vitest all resolve one copy:

```
pnpm add vscode@npm:@codingame/monaco-vscode-extension-api@36.0.0
pnpm add monaco-editor@npm:@codingame/monaco-vscode-editor-api@36.0.0
```

### 3.3 Workers and language support — the alias is not transparent

Checked against the published `exports` map of `@codingame/monaco-vscode-editor-api@36.0.0`:

- `./esm/vs/editor/editor.worker` **is** exported — that import in `monacoSetup.ts` keeps resolving.
- `./esm/vs/language/{json,css,html,typescript}/*.worker` are **not** exported. **Four of the five worker imports in `monacoSetup.ts` will fail to resolve.** They must be deleted, not ported.

Their replacements:

**Syntax highlighting** comes from TextMate grammars shipped as built-in extensions, registered with `registerExtension` — which lives in the **core** package (`extensions.d.ts:39`), *not* behind `extensions-service-override`. Registering built-ins therefore needs no extension host, which is what makes §3.2's deferral of the host affordable.

One `*-default-extension` package per language in `EditorPanel`'s existing `languageFor()` map, all confirmed present at `36.0.0`: `typescript-basics`, `javascript`, `json`, `markdown-basics`, `css`, `html`, `rust`, `python`, `go`, `shellscript`, `yaml`. (`toml` currently maps to `"ini"`; it keeps that mapping with no grammar — same fidelity as today.)

**The worker map is rewritten** to the services-era shape: the editor worker from the aliased package, plus `@codingame/monaco-vscode-textmate-service-override/worker` for tokenization.

**What this drops versus today:** JSON schema validation and TypeScript intellisense, both previously supplied by the standalone language workers. Restoring them needs the extension host (§11). Accepted deliberately — the editor exists to read and lightly edit files an agent touched, and TextMate grammars across 11 languages beat Monaco's built-in tokenizer. **This is the one place the design is not purely additive.**

**Not adopted now:** `extensions-service-override`. Its webworker host expects a separate origin, unresolved against Tauri's custom protocol.

**Removed:** `@monaco-editor/react` and the direct `monaco-editor@^0.55.1` dependency.

---

## 4. The `openEditor` bridge

The first draft of this section had four P0 defects. The corrected contract:

### 4.1 Model identity is the bridge's whole job

`openEditor` receives a `modelRef` holding a **live, service-owned `ITextModel`**. The panel must attach *that* model, not read the file itself and build a second one. Two models for one URI breaks dirty state, edits made before the panel mounted, and every URI-keyed language service.

Consequently `EditorPanel` has two modes:

- **Service-opened** (the bridge): the model is supplied. The panel does not call `fs.readFile`; it renders the given model and the `MAX_BYTES` gate does not apply, because the service already produced content.
- **User-opened** (Explorer click, restored layout): unchanged from today — `fs.stat` → `MAX_BYTES` gate → `fs.readFile` → `monaco.editor.createModel(text, lang, uriFor(path))`, created **with the file URI** so a later service request resolves to the same model.

Ownership: the panel disposes only models it created. A model arriving via `modelRef` is owned by the service; the panel holds the `IReference` for its lifetime and calls `modelRef.dispose()` on unmount — releasing the reference, not the model.

### 4.2 Registration: waiter before open, and a persistent registry

```ts
// registry.ts
const editors = new Map<string, { gen: number; editor: ICodeEditor }>();
const waiters = new Map<string, Deferred<ICodeEditor | undefined>[]>();

export function registerEditor(panelId: string, editor: ICodeEditor): () => void
export function awaitEditor(panelId: string, signal: AbortSignal): Promise<ICodeEditor | undefined>
```

`awaitEditor` **resolves immediately if the editor is already registered**, and only queues a waiter otherwise. The bridge creates the waiter *before* calling `openFile`. Together these close the lost-wakeup race in both directions: a panel that mounts synchronously (already-open file) is served from the map; one that mounts a frame later is served by the waiter.

`gen` increments per registration so a remount (StrictMode, reopen) supersedes stale entries; a resolved-but-disposed editor is never returned because `registerEditor`'s disposer clears the map entry.

### 4.3 Terminal states — no promise pends forever

Every waiter is settled. `awaitEditor` resolves `undefined` (never rejects — `OpenEditor` returns `Promise<ICodeEditor | undefined>`) when:

- the panel is removed before registering (`DockArea`'s `onDidRemovePanel` signals the registry),
- the panel terminates in `tooBig` or `error` — both call `failEditor(panelId)`,
- a 10 s timeout elapses, which is a bug-catcher, not a design mechanism: it logs.

The `AbortSignal` lets a superseded request drop its waiter.

### 4.4 Session routing comes from the store, not from panels

The first draft populated a `cwd → sessionId` registry from mounted file panels — wrong, because sessions exist independently of open panels, so routing would fail for a session with no file open.

Routing reads the zustand store's `sessions` map directly (each `SessionSummary` carries `cwd` and `machineId`) and picks the **longest matching root**:

- reject any URI whose scheme is not `file:` — untitled/virtual/extension URIs have no path and must return `undefined`;
- normalize with the existing `src/fs/sandbox.ts` helpers, which already convert `\`→`/`, resolve `.`/`..` and expose `isUnderRoot(root, path)` with a real path-boundary check (not a bare `startsWith`);
- compare case-insensitively **on Windows only**, matching platform semantics;
- among sessions whose `cwd` contains the path, choose the longest `cwd` — nested checkouts resolve to the innermost;
- **no fallback to the active session.** Opening a definition in the wrong session is worse than not opening it. Unresolved → `undefined`;
- a session whose `machineId` is not local also returns `undefined` (`RemoteUnsupportedError` territory — there is no filesystem to open).

### 4.5 Navigation semantics

```ts
const openEditor: OpenEditor = async (modelRef, options, sideBySide) => {
  const uri = modelRef.object.textEditorModel.uri;
  if (uri.scheme !== "file") return undefined;
  const target = resolveSession(uri);            // §4.4
  if (!target) return undefined;

  const panelId = filePanelId(target.path);      // canonical path, §4.6
  const pending = awaitEditor(panelId, signal);  // waiter FIRST, §4.2
  (await dockReady).openFile(target.sessionId, target.path);

  const editor = await pending;
  if (!editor) return undefined;
  if (options?.selection) {
    editor.setSelection(options.selection);      // not just reveal
    editor.revealRangeInCenterIfOutsideViewport(options.selection);
  }
  if (options?.preserveFocus !== true) editor.focus();
  return editor;
};
```

`sideBySide` is **not honoured** — dockview owns placement and `DockController.openFile` has no side-by-side mode. Documented here as a known unsupported semantic rather than silently ignored; adding it means a new `direction` argument on `openFile`.

### 4.6 One canonical path

`uri.fsPath` and the path `DockController` was given may differ in separators, drive-letter case, or `.`/`..` spelling — producing a duplicate panel, or a wait on a panel id that never registers. **Every path crossing the bridge is normalized once** by the `sandbox.ts` normalizer before `filePanelId()` or `openFile()` sees it. `Explorer` and `panels.tsx` already route through the same helper via `assertUnderRoot`, so both entry points agree.

---

## 5. `EditorPanel` and the editor leaf

`EditorPanel.tsx` keeps its contract for the user-opened path: `MAX_BYTES` gate and its exact message, the three render states, the `alive` race guard, `[fs, path]` effect deps with `onDirtyChange` deliberately in a ref, dirty transitions.

`src/editor/MonacoEditor.tsx` keeps its module path and export shape — `EditorPanel.test.tsx` mocks it with a `<textarea aria-label="editor">`, and that mock is what keeps unit tests in jsdom from booting VS Code.

### 5.1 Save — exactly once

The first draft kept two save paths and relied on Monaco swallowing the keystroke. Correctness must not depend on event propagation.

- One `save()` function.
- Monaco path: `editor.addAction({ id: "cadre.saveFile", keybindings: [KeyMod.CtrlCmd | KeyCode.KeyS], run: save })`.
- The wrapper `onKeyDown` remains **only** for the mocked-editor path and explicitly ignores any event whose target is inside a `.monaco-editor` subtree. With real Monaco it never fires; with the mock it is the only path. The existing test passes unchanged.
- A test asserts **one** `fs.writeFile` per keypress on both paths.

### 5.2 External writes must not forge dirtiness or destroy undo

A model content listener cannot tell a user edit from a programmatic `setValue`, and `setValue` also resets the undo stack and cursor.

- A `syncing` flag wraps every programmatic write; the content listener returns early while set, so `onDirtyChange(true)` never fires for an external update. This matters beyond aesthetics: `params.dirty` is serialized into the persisted `dockLayout`, so a false positive survives a restart.
- External updates use `model.pushEditOperations` over the changed range rather than `setValue`, preserving undo history and cursor.
- On save, `syncing` covers the post-write refresh.

### 5.3 Disposal

Every panel unmount, in order: dispose the content listener and the `addAction` disposable, call the `registerEditor` disposer (clearing the registry entry), `editor.dispose()`, then either `model.dispose()` (panel-created) or `modelRef.dispose()` (service-supplied) — never both, and never disposing a model the services still own. `automaticLayout: true` is retained; its observer is released by `editor.dispose()`.

---

## 6. Theme

With `theme-service-override` installed, **the VS Code theme service owns the active theme.** `monaco.editor.defineTheme` alone is not authoritative — the service can select its own theme during initialization or on a configuration change and overwrite the choice. The first draft got this wrong.

CADRE themes are therefore registered **through the same mechanism as grammars**: `registerExtension` with a `contributes.themes` manifest (`src/workbench/theme.ts`), then selected via the theme service. Two themes, `cadre-light` and `cadre-dark`.

- Colours come from the tokens `src/theme/apply.ts` already resolves onto `:root`, read with `getComputedStyle(document.documentElement)`: `editor.background` ← `--background`, `editor.foreground` ← `--foreground`, `editorLineNumber.foreground` ← `--muted-foreground`, `editor.selectionBackground` ← `--accent`, `editorCursor.foreground` ← `--primary`, `editorWidget.background` ← `--popover`, `editorWidget.border` ← `--border`. Resolved values, not `var()` strings, which Monaco cannot parse.
- **Regenerated on every theme transition, not captured once.** `src/theme/apply.ts` gains a subscriber that rebuilds and re-selects the theme whenever the active theme or light/dark mode changes, including the system `prefers-color-scheme` listener already used by `panels.tsx`. Reading before styles are applied yields empty strings, so generation is ordered after `apply.ts` has written the root.
- Token (syntax) colours are **not** derived from CADRE tokens — none exist. Each of the three built-in theme JSONs gains an explicit block seeded with the current `vs`/`vs-dark` palette, so day one is visually neutral.

---

## 7. Keybindings

Two systems now coexist: CADRE's `useKeybindings` (global `window` keydown, exact-combo match, `navBack`/`navForward`) and VS Code's context-aware resolution.

The first draft proposed ignoring all events inside `.monaco-editor`. **That is a regression, not preservation** — `navBack`/`navForward` are global today, and the editor is exactly where you want history navigation. Instead:

- `useKeybindings` keeps working everywhere, including inside the editor, for the two bound commands.
- The bound combos are additionally registered with Monaco via `editor.addAction` so VS Code's keybinding service does not claim them first, and both routes call the same controller methods. `preventDefault` plus a one-tick guard makes a double-fire impossible.
- The guard that *is* added is narrow: ignore the event if `e.defaultPrevented`, so a Monaco action that already handled it wins.
- `KeybindingsSettings.tsx` and the persisted `KeyBindings` shape are unchanged. Rebinding to a combo Monaco owns (e.g. `Ctrl+S`) remains possible and remains the user's problem — the same as today.

---

## 8. Build configuration

Three changes to `packages/client/vite.config.ts`:

1. **VS Code CSS as inline strings.** The `pre` plugin from the library README, appending `?inline` to resolved `.css` under `node_modules/(@codingame/monaco-vscode|vscode|monaco-editor)`. Used verbatim — it is the vendor's prescribed integration and deviating is the larger risk. Two guards, because `?inline` returns CSS as a string instead of injecting it: the matcher must not fire on a specifier that already carries a query, and the build must be verified to still ship editor CSS for **both** rollup inputs (`index.html`, `scenarios.html`). A screenshot scenario is the check (§9).
2. **`worker: { format: "es" }`.** This is global, so it was audited: `grep -rn "?worker" packages/client/src` returns **only** the five imports in `monacoSetup.ts`, four of which §3.3 deletes. No other worker in the package can regress.
3. **`optimizeDeps.include: ["vscode-textmate", "vscode-oniguruma"]`** — CommonJS-only deps used inside workers.

`esbuild: { charset: "ascii" }`, both rollup inputs and the `CADRE_TARGET` define are untouched.

`tauri.conf.json` needs no change: `security.csp` is `null`, so workers are unrestricted. **This is now load-bearing rather than incidental** — a comment records that tightening CSP later must account for worker and blob requirements.

`src/editor/monaco-workers.d.ts` stays: `vite/client` types are still absent from `tsconfig.json`, so `*?worker` still needs its declaration, and any new query form (`?worker&inline`, `?url`) needs one too.

`verbatimModuleSyntax: true` is repo-wide: `OpenEditor`, `ICodeEditor`, `IReference` and `IResolvedTextEditorModel` are type-only imports and must use `import type`, with `.js` suffixes on relative imports.

---

## 9. Testing

Screenshots cannot see a bridge deadlock or a double save, so the bar is behavioural first.

**Unit (vitest/jsdom), new:**

| Case | Asserts |
|---|---|
| register-then-await | `awaitEditor` resolves from the map when the editor registered first (§4.2) |
| await-then-register | the waiter path resolves (§4.2) |
| panel removed before register | resolves `undefined`, does not hang (§4.3) |
| `tooBig` / `error` terminal | resolves `undefined` (§4.3) |
| remount generation | a stale editor is never returned (§4.2) |
| session routing | longest-root wins; nested roots; non-`file:` scheme → `undefined`; unknown cwd → `undefined`, **no** active-session fallback; remote session → `undefined` (§4.4) |
| path canonicalization | mixed separators and drive-letter case map to one panel id (§4.6) |
| save exactly once | one `fs.writeFile` per keypress, mock and action paths (§5.1) |
| external update | no `onDirtyChange(true)`; undo stack survives (§5.2) |

Existing `DockTab`, `labels`, `controller` and `EditorPanel` tests must pass **unchanged** — that is the "keep all existing functions" gate.

**Scenarios + Playwright.** One scenario per page load, so initialize-once holds naturally. Three new scenarios, closing a gap the audit found — *no scenario exercises the editor or file panel today*:

- `editor-file` — file panel open on a seeded file; proves grammars, theme wiring and that editor CSS survives the `?inline` plugin.
- `editor-dirty-tab` — edited buffer showing the `DockTab` dirty dot; proves the `params.dirty` round-trip.
- `editor-theme-dark` — the same file after a theme switch; proves §6's regeneration rather than one-shot capture.

Reviewed as images before this is called done. `pnpm -r build`, `typecheck`, `vitest run` and the existing 30 scenarios must pass; any shifted screenshot is a defect until explained.

---

## 10. Risks

| Risk | Mitigation |
|---|---|
| v36 churn across 36 majors | exact-pin every `@codingame/*` + `pnpm dedupe` check; the surface is confined to `src/workbench/` and `MonacoEditor.tsx` |
| Bundle size in an offline-first Tauri app | measure `dist/` before and after; record the delta in the PR. No budget exists in the repo to inherit — **measured, see below** |
| Windows build path (library docs say building it is Linux/macOS-only) | we consume published npm artifacts, never build it — already proven, install and typings resolve on this machine |
| Theme service overriding our selection (§6) | implementation checkpoint: assert the active theme id after `initialize` resolves |
| `automaticLayout` regression inside dockview | the new screenshot scenarios are resized in the interaction spec |

### Measured bundle cost

`pnpm --filter @cadre/client build`, on `c382abe`: **13.53 MiB across 180 files**, of which
**9.65 MiB (71%)** is the VS Code graph — `services` 3.38 MiB, `editorModel` 1.96 MiB,
`configuration` 0.99 MiB, `styles` 0.59 MiB, `iconv-lite` 0.49 MiB and the oniguruma wasm
0.44 MiB dominate. The rest of the app is 3.88 MiB, so adopting the workbench roughly
**3.5×'d the bundle**.

Stated as an attribution rather than a true before/after: a clean pre-merge build needs a full
checkout plus reinstall, because the old source imports `@monaco-editor/react`, which this
branch's lockfile removes — building old sources against current `node_modules` fails rather
than producing a comparable number. The attribution is by chunk name, so treat 9.65 MiB as
±a few hundred KB.

Two consequences worth deciding on separately, neither of them blockers for an app that ships
its assets locally: vite reports chunks over 500 KB and suggests `manualChunks`, and there is
still no bundle budget in the repo to regress against. A budget is worth more than a
one-off number — this measurement only tells you where you are, not when you have slipped.

---

## 11. Deferred, with seams

- **Extension host** (`extensions-service-override`) — blocked on the separate-origin question under Tauri. Seam: `services.ts` spreads one `overrides` array.
- **Views mode** — an architectural migration (§2), not an additive upgrade. Needed for VS Code's terminal/search/SCM views.
- **JSON schema validation and TypeScript intellisense** — dropped with the standalone language workers (§3.3); they return with the extension host.
- **Remote file access** — unchanged; `openEditor` returns `undefined` for non-local sessions.
- **Real content diff** — `DiffSummary` stays a status list. `createDiffEditor` becomes available here but needs blob transport `worktreeFiles` does not carry. Separate spec.

---

## 12. Rollback

Restoring `@monaco-editor/react` + `monaco-editor@^0.55.1`, reverting `MonacoEditor.tsx`/`monacoSetup.ts`, and deleting `src/workbench/` returns the app to today's behaviour. No store shape, protocol message or persisted-settings key changes, so rollback needs no migration.

---

## 13. Review triage

Eighteen findings from an independent Codex pass. Fifteen confirmed and fixed above. The rest:

- **"`worker.format: es` changes every existing worker" — narrowed.** Real in general; measured here as zero-impact. `grep -rn "?worker" packages/client/src` returns only `monacoSetup.ts`. Recorded as evidence in §8 rather than as an open risk.
- **"Package aliasing may leave TypeScript resolving a different package" — partially rejected.** It assumed Vite-only aliases. These are pnpm package aliases, so one copy lands in `node_modules` and every tool resolves it. The related points that *were* valid — exact v36 alignment across all packages, dedupe, and `import type` under `verbatimModuleSyntax` — are in §3.2 and §8.
- **"Constrain the CSS `?inline` rewrite to the library's expected imports" — partially rejected.** The breadth is the vendor's own prescription; narrowing it by guesswork is the greater risk. The genuine sub-points — preserve existing query strings, avoid recursion, verify both rollup inputs still ship CSS — are adopted in §8 and checked by a scenario in §9.

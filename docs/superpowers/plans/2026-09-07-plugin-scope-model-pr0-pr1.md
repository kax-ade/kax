# Plugin Scope Model — PR 0 (delete Pixel Studio) and PR 1 (vocabulary, manifest, resolver)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the session-or-project XOR with a declared scope chain (`app < machine < project < session`) per contribution, one resolver behind every entry point, and the daemon advertising and enforcing levels — after first deleting the half-removed Pixel Studio plugin that is in the way.

**Architecture:** A zod-free `plugin-anchors` module in `@cadre/protocol` defines `pluginLevelOf`/`truncatePluginAnchors` and is the only place the chain rule lives (client, frame runtime, and — mirrored by hand in one small Rust module — the daemon). Every editor/widget/service contribution declares `scope: {min, max}`; menus filter by the level they stand at; `openPlugin` truncates or prompts; the pane keys its special behaviours (`frame: "native"`, `downloads`) on declared fields; the daemon refuses a call below a contribution's `min` and advertises `supportedLevels`.

**Tech Stack:** TypeScript (Zod schema, React, VS Code workbench API via `@codingame/monaco-vscode-*`, vitest, Playwright), Rust (`cadred`, serde, tokio), pnpm workspace.

**Spec:** `docs/superpowers/specs/2026-09-07-plugin-scope-model-design.md`

**Repo rules that apply to every task:** signed commits (`git commit` signs automatically), Conventional Commits with scope `desktop`/`protocol`/`cadred`, never edit `crates/cadre-protocol/src/generated.rs` by hand, never edit `CLAUDE.md`. Run from the worktree root `C:\Users\<you>\WebstormProjects\cadre\.claude\worktrees\plugin-scope-model`. The worktree guard refuses compound shell commands (`&&`, loops, `git -C`) — run steps as separate plain commands.

---

## Milestone A — PR 0: delete Pixel Studio

Branch: `worktree-plugin-scope-model` (current). Open as its own PR before starting Milestone B.

### Task A1: Remove the Pixel Studio frame, bridge and fixtures

**Files:**
- Delete: `packages/client/src/plugins/asepriteBridge.ts`, `packages/client/src/plugins/asepriteBridge.test.ts`, `packages/client/src/plugins/asepriteFrame.tsx`, `packages/client/src/plugins/asepriteFrame.css`, `packages/client/src/plugins/legacyPixelContract.ts`, `packages/client/src/test-support/pixelLegacyFrame.tsx`, `packages/client/src/scenarios/asepriteFixture.ts`, `packages/client/src/scenarios/fixtures/pixel-legacy.json`, `packages/client/aseprite.html`
- Delete: `packages/client/e2e/plugin-aseprite-lifecycle.spec.ts`, `packages/client/e2e/plugin-aseprite-layout.spec.ts`, `packages/client/e2e/plugin-aseprite-editing.spec.ts`
- Modify: `packages/client/plugin-frames.json` (remove the `"aseprite"` entry, lines 22-25)
- Modify: `packages/client/vite.plugin.config.ts:117-120` (remove the `CADRE_ASEPRITE_SOURCE` alias block)
- Modify: `packages/client/vite.config.ts:106` (remove the `aseprite.html` skip line)
- Modify: `packages/client/scripts/plugin-frame-csp.mjs:19` → `.filter(name => name.endsWith(".html"))`
- Modify: `packages/client/e2e/_aseprite.ts` — delete `openPixelStudio` and `pixelStudio`; keep `canvasPixels`, `drawPixel`, `decodePng`, `downloadedBytes`
- Modify: `packages/client/src/i18n/catalogs/en/workspace.ts:26-28`, `packages/client/src/i18n/catalogs/zh-CN/workspace.ts:5-7` — delete `restoreLegacyTitle`, `restoreLegacyDetail`, `restoreLegacy`

- [ ] **Step 1: Delete the files listed above** with `git rm`.
- [ ] **Step 2: Apply the listed edits.** In `_aseprite.ts`, remove only the two aseprite-specific exports; grep the four remaining importers (`plugin-2d-studio.spec.ts`, `plugin-real-daemon.spec.ts`, `plugin-sidebar.spec.ts`, `plugin-project-isolation.spec.ts`) and confirm none imports `openPixelStudio`/`pixelStudio` after the change; if one does, the test it drives was a Pixel Studio test — delete that case.
- [ ] **Step 3: Run the i18n catalog test** to prove the two catalogs still agree: `pnpm --filter @cadre/client exec vitest run src/i18n`. Expected: PASS.
- [ ] **Step 4: Commit** — `chore(desktop): remove the pixel studio frame, bridge and fixtures`.

### Task A2: Remove the `aseprite` branches from generic host code

**Files:**
- Modify: `packages/client/src/workbench/pluginBundles.ts` (lines 1, 60, 63, 72, 101)
- Modify: `packages/client/src/workbench/pluginPane.ts` (lines 16, 260-264, 471-475, 715-717, 733-735)
- Modify: `packages/client/src/plugins/hostInstall.ts` (lines 17, 262, 274)
- Modify: `packages/client/src/components/pluginIcon.tsx:34`
- Modify: `packages/client/src/workbench/pluginRegistry.ts:36-37` (comment: drop the Pixel Studio sentence)
- Modify: `packages/client/src/scenarios/registry.tsx` — remove the imports at `:38-39`, `asepriteEnabled` at `:2658`, the roster gate `:2698`, `installAsepriteFixture()` `:2715`, the session name/transcript sample `:2731`, `:2740-2744`, the `BUNDLED_PLUGIN_ROSTER` entry `:3522`, `PLUGIN_OPEN_TARGETS.aseprite` `:3613`, and the scenarios at `:6136-6150` and `:11153-11168` (`buddy-aseprite-pane`, `buddy-aseprite-open`, `buddy-aseprite-dark`)
- Modify: `packages/client/e2e/screenshots.spec.ts:35` — drop `setMachinePluginEnabled('aseprite', false)`
- Test: `packages/client/src/workbench/pluginPane.test.ts:358-370`, `pluginSaves.test.ts:4`, `frameRuntimeBinary.test.ts:10,49`, `PluginSidebar.test.tsx`, `PluginAgentTargetDialog.test.tsx:11`, `hostInstall.test.ts:299`, `studioWorkspaceBridge.test.ts:36` — these use `"aseprite"` only as a fixture id; rename the fixture to `"asset-studio"`/`"asset-studio.editor"` where the test's behaviour does not depend on the id, and delete a case whose *behaviour* was the aseprite exemption (`pluginPane.test.ts` "preserve an admitted editor while the roster reconnects" if present).

- [ ] **Step 1: `pluginBundles.ts`** — remove the `legacyPixelContract` import, `ASEPRITE_BUNDLE_URL`, its spread into `PLUGIN_BUNDLE_URLS`, the `BUNDLES` row, and the `if (pluginId === ASEPRITE_PLUGIN_ID …)` line in `pluginBundleUrl`.
- [ ] **Step 2: `pluginPane.ts`** — remove the `forgetAsepriteDraft` import; in `reconcile` replace lines 260-264 with plain `if (status === "unknown") { this.teardownFrame(); return; }` and rewrite the comment to: `// Unknown grants no frame: the roster is the authority on whether this tab may load.`; in the close handler change the message to `"This draft has not been saved."`, delete `if (result.confirmed) forgetAsepriteDraft(this);`; in `open` delete the three-line aseprite rewrite and the `arrangeGroups(MAXIMIZE)` block (and the now-unused `GroupsArrangement` import if nothing else uses it).
- [ ] **Step 3: `hostInstall.ts`** — remove the import, the `unregisterAseprite` const and its call.
- [ ] **Step 4: `pluginIcon.tsx`** — remove the `aseprite: Grid2X2,` row and the `Grid2X2` import if unused.
- [ ] **Step 5: `scenarios/registry.tsx` and `screenshots.spec.ts`** — apply the listed removals. Then `pnpm --filter @cadre/client typecheck` (expected: clean; fix any dangling reference it names).
- [ ] **Step 6: Tests** — apply the fixture renames; run `pnpm --filter @cadre/client exec vitest run src/workbench src/plugins src/components`. Expected: PASS.
- [ ] **Step 7: Commit** — `refactor(desktop): drop the pixel studio branches from the plugin host`.

### Task A3: Rename the browser download fallback and drop the Tauri command

**Files:**
- Rename: `packages/client/src/platform/aseprite-export.ts` → `packages/client/src/platform/browser-download.ts`
- Modify: `packages/client/src/platform/studio-export.ts:2,4`
- Delete: `packages/client/src-tauri/src/aseprite_export.rs`
- Modify: `packages/client/src-tauri/src/main.rs:5,334`

- [ ] **Step 1: Write `browser-download.ts`** — the body of `saveAsepriteExport` minus the Tauri branch:

```ts
/**
 * Save bytes through the browser's own download path. Used only where no native dialog exists
 * (the web build); the desktop app streams through `studio_export_*` instead. Browsers cannot say
 * whether the user accepted or the browser blocked the download, so `confirmed` is always false.
 */
export async function saveBrowserDownload(name: string, mimeType: string, bytes: Uint8Array): Promise<{ saved: boolean; confirmed: boolean }> {
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mimeType }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  try { anchor.click(); } finally {
    anchor.remove();
    // Let the browser begin reading before releasing the bytes (especially Firefox).
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return { saved: true, confirmed: false };
}
```

- [ ] **Step 2: `studio-export.ts`** — `import { saveBrowserDownload } from './browser-download.js';` and `if (!hasTauriBridge()) return saveBrowserDownload(name, mime, bytes);`.
- [ ] **Step 3: Tauri** — `git rm packages/client/src-tauri/src/aseprite_export.rs`; remove `mod aseprite_export;` and the `aseprite_export::save_aseprite_export,` handler line from `main.rs`. Run `cargo check` in `packages/client/src-tauri` (expected: clean).
- [ ] **Step 4: Run** `pnpm --filter @cadre/client typecheck` and `pnpm --filter @cadre/client exec vitest run src/platform`. Expected: PASS.
- [ ] **Step 5: Commit** — `refactor(desktop): rename the browser download fallback`.

### Task A4: Full suites, review, PR

- [ ] **Step 1:** `pnpm --filter @cadre/client test` (whole client suite; needs `cargo` on PATH). Expected: PASS. Then `pnpm --filter @cadre/client build` (expected: builds; `build-plugin-frames.mjs` no longer lists aseprite).
- [ ] **Step 2:** `pnpm --filter @cadre/client test:e2e` — expected: PASS apart from the known flaky 3d-previewer PBR specs (memory: `pbr-animation-e2e-flaky`); rerun a red spec alone before believing it.
- [ ] **Step 3:** Own review of `git diff main --stat` and the diff. Then the independent pass: pipe `git diff main` into Codex per CLAUDE.md ("Review the diff below. Do not run any commands or read any files. Hunt for: a deleted export still imported somewhere; a test that now passes for the wrong reason; Asset Studio's legacy-draft recovery or web export accidentally removed."). Triage every finding.
- [ ] **Step 4:** Push with `HOME=/c/Users/<you> git push -u origin worktree-plugin-scope-model` (memory: `git-push-home-workaround`; run it as a helper script if the worktree guard refuses the env prefix). `gh pr create --title "chore(desktop): delete the pixel studio plugin" --body "<what/why, which review route>"`. Confirm `gh pr view --json mergeable` is `MERGEABLE`, then `gh pr merge --squash --delete-branch=false`. Watch the CI run that lands on `main`.

---

## Milestone B — PR 1: vocabulary, manifest, resolver

Start a fresh branch from the merged `main`: `git fetch origin`, `git checkout -b plugin-scope-vocabulary origin/main` (in the same worktree). The spec commits from Milestone A are on `main` now.

### File structure

**New**
- `packages/protocol/src/plugin-anchors.ts` — zod-free: `PLUGIN_SCOPE_LEVELS`, `PluginScopeLevel`, `PluginAnchors`, `pluginLevelOf`, `pluginLevelAtLeast`, `truncatePluginAnchors`, `samePluginAnchors`.
- `packages/protocol/src/plugin-anchors.test.ts`
- `crates/cadre-protocol/src/plugin_anchors.rs` — `plugin_level_of(&PluginContextRef) -> PluginScopeLevel`, `level_at_least`, `contribution_scope(&PluginManifest, &str) -> Option<PluginScope>`.
- `packages/client/src/components/openPlugin.ts` — the resolver (`openPlugin`, `pluginTargetCandidates`).
- `packages/client/src/components/openPlugin.test.ts`
- `packages/client/src/components/pluginTarget.ts` — the module-level picker request (mirrors `plugins/agentTarget.ts`).
- `packages/client/src/components/PluginTargetDialog.tsx` — the one generic picker (mirrors `PluginAgentTargetDialog.tsx`).
- `packages/client/src/workbench/pluginScope.ts` — `contributionScope(manifest, contributionId)`, `contributionOffered(plugin, contributionId, level)`, and the bundled-manifest fallback.

**Modified**
- `packages/protocol/src/plugins.ts`, `src/index.ts`, `package.json`, `tsup.config.ts`; `schema/emit.test.ts`, `schema/vectors.test.ts`, `schema/README.md` (censuses).
- `plugins/*/manifest.json` (six), `plugins/frame-runtime/index.ts`, `plugins/frame-runtime/package.json`.
- `crates/cadre-protocol/src/lib.rs`, `crates/cadred/src/plugins.rs`, `host.rs`, `asset_studio/authz.rs`.
- Client: `workbench/pluginContext.ts`, `pluginBundles.ts`, `pluginPane.ts`, `pluginBridge.ts`, `pluginEditorInput.ts`; `plugins/hostInstall.ts`, `pluginClient.ts`, `desktopPetBridge.ts`; `components/pluginHeaderActions.ts`, `SessionHeader.tsx`, `PluginSidebar.tsx`, `PluginWidgetLayer.tsx`, `workspacePages/PluginStorePage.tsx`, `AppShell.tsx`; `store/context.ts`, `store.ts`, `controller.ts`.

**Deleted**
- `packages/client/src/components/pluginProjects.ts` (+ test if any).

### Task B1: `plugin-anchors` — the one chain rule

**Files:**
- Create: `packages/protocol/src/plugin-anchors.ts`
- Create: `packages/protocol/src/plugin-anchors.test.ts`
- Modify: `packages/protocol/src/index.ts` (add `export * from "./plugin-anchors.js";`)
- Modify: `packages/protocol/package.json` — add exports subpath; `packages/protocol/tsup.config.ts` — add entry

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from "vitest";
import { pluginLevelOf, pluginLevelAtLeast, samePluginAnchors, truncatePluginAnchors } from "./plugin-anchors.js";

describe("pluginLevelOf", () => {
  it("reads the deepest link present", () => {
    expect(pluginLevelOf({})).toBe("app");
    expect(pluginLevelOf({ machineId: "m" })).toBe("machine");
    expect(pluginLevelOf({ machineId: "m", workspacePath: "/p" })).toBe("project");
    expect(pluginLevelOf({ machineId: "m", workspacePath: "/p", sessionId: "s" })).toBe("session");
    // An older client's session call carries no directory; the session's own cwd is authoritative.
    expect(pluginLevelOf({ machineId: "m", sessionId: "s" })).toBe("session");
  });
  it("refuses a link without its machine, and empty links", () => {
    expect(pluginLevelOf({ workspacePath: "/p" })).toBeUndefined();
    expect(pluginLevelOf({ sessionId: "s" })).toBeUndefined();
    expect(pluginLevelOf({ machineId: " " })).toBeUndefined();
    expect(pluginLevelOf({ machineId: "m", workspacePath: "" })).toBeUndefined();
    expect(pluginLevelOf({ machineId: "m", workspacePath: "/p", sessionId: "" })).toBeUndefined();
  });
});

describe("pluginLevelAtLeast", () => {
  it("orders app < machine < project < session", () => {
    expect(pluginLevelAtLeast("session", "project")).toBe(true);
    expect(pluginLevelAtLeast("project", "session")).toBe(false);
    expect(pluginLevelAtLeast("app", "app")).toBe(true);
  });
});

describe("truncatePluginAnchors", () => {
  const full = { machineId: "m", workspacePath: "/p", sessionId: "s" };
  it("drops the links below the level", () => {
    expect(truncatePluginAnchors(full, "session")).toEqual(full);
    expect(truncatePluginAnchors(full, "project")).toEqual({ machineId: "m", workspacePath: "/p" });
    expect(truncatePluginAnchors(full, "machine")).toEqual({ machineId: "m" });
    expect(truncatePluginAnchors(full, "app")).toEqual({});
  });
  it("never adds a link", () => {
    expect(truncatePluginAnchors({ machineId: "m" }, "session")).toEqual({ machineId: "m" });
  });
});

describe("samePluginAnchors", () => {
  it("compares the three links and nothing else", () => {
    expect(samePluginAnchors({ machineId: "m", sessionId: "s" }, { machineId: "m", sessionId: "s", extra: 1 } as never)).toBe(true);
    expect(samePluginAnchors({ machineId: "m" }, { machineId: "n" })).toBe(false);
  });
});
```

- [ ] **Step 2: Run** `pnpm --filter @cadre/protocol exec vitest run src/plugin-anchors.test.ts` — expected: FAIL, module not found.
- [ ] **Step 3: Write the module**

```ts
/**
 * The plugin scope chain, as one rule.
 *
 * A plugin instance is bound by a chain of anchors -- `app < machine < project < session` -- and
 * the level of an instance is the deepest link it holds. `sessionId` and `workspacePath` each
 * require `machineId`; a session instance *usually* carries its `workspacePath` too (the resolver
 * fills it from the session's cwd) but is not required to, because the daemon takes a session's
 * directory from the session itself and an older client sends `{machineId, sessionId}` alone.
 *
 * Zod-free on purpose: `plugins/frame-runtime` imports this into every sandboxed frame document
 * through the `@cadre/protocol/plugin-anchors` subpath, and must not pull the schema barrel in.
 * The Rust twin is `crates/cadre-protocol/src/plugin_anchors.rs`; keep the two in step.
 */

export const PLUGIN_SCOPE_LEVELS = ["app", "machine", "project", "session"] as const;
export type PluginScopeLevel = (typeof PLUGIN_SCOPE_LEVELS)[number];

/** The anchors one instance holds. See the module header for the chain rule. */
export interface PluginAnchors {
  machineId?: string;
  workspacePath?: string;
  sessionId?: string;
}

const present = (value: string | undefined): boolean => typeof value === "string" && value.trim().length > 0;
const absent = (value: string | undefined): boolean => value === undefined;

/**
 * The level of `anchors`, or `undefined` for a broken chain: a link without its machine, or a link
 * that is present but empty. `undefined` is a refusal everywhere it is read -- a caller that wants
 * a default must say so.
 */
export function pluginLevelOf(anchors: PluginAnchors): PluginScopeLevel | undefined {
  const { machineId, workspacePath, sessionId } = anchors;
  for (const link of [machineId, workspacePath, sessionId]) {
    if (!absent(link) && !present(link)) return undefined;
  }
  if (absent(machineId)) return absent(workspacePath) && absent(sessionId) ? "app" : undefined;
  if (!absent(sessionId)) return "session";
  if (!absent(workspacePath)) return "project";
  return "machine";
}

export function pluginLevelAtLeast(level: PluginScopeLevel, floor: PluginScopeLevel): boolean {
  return PLUGIN_SCOPE_LEVELS.indexOf(level) >= PLUGIN_SCOPE_LEVELS.indexOf(floor);
}

/** The lower of two levels. */
export function minPluginLevel(a: PluginScopeLevel, b: PluginScopeLevel): PluginScopeLevel {
  return pluginLevelAtLeast(a, b) ? b : a;
}

/** Drop the links below `level`. Never adds one: truncating `{machineId}` to `session` is `{machineId}`. */
export function truncatePluginAnchors(anchors: PluginAnchors, level: PluginScopeLevel): PluginAnchors {
  const out: PluginAnchors = {};
  if (level === "app") return out;
  if (anchors.machineId !== undefined) out.machineId = anchors.machineId;
  if (level === "machine") return out;
  if (anchors.workspacePath !== undefined) out.workspacePath = anchors.workspacePath;
  if (level === "project") return out;
  if (anchors.sessionId !== undefined) out.sessionId = anchors.sessionId;
  return out;
}

export function samePluginAnchors(a: PluginAnchors, b: PluginAnchors): boolean {
  return a.machineId === b.machineId && a.workspacePath === b.workspacePath && a.sessionId === b.sessionId;
}
```

- [ ] **Step 4: Wire the subpath.** `package.json` `exports`:

```json
"exports": {
  ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" },
  "./plugin-anchors": { "types": "./dist/plugin-anchors.d.ts", "import": "./dist/plugin-anchors.js" }
}
```

`tsup.config.ts`: `entry: ["src/index.ts", "src/plugin-anchors.ts"]`. Add `export * from "./plugin-anchors.js";` to `src/index.ts`. (The barrel re-export means the emitter's `collectSchemas` sees this module; it exports no zod schema, so the `$defs` census is unchanged — `emit.test.ts` will confirm.)

- [ ] **Step 5: Run** the test file (PASS) then `pnpm --filter @cadre/protocol build` and confirm `dist/plugin-anchors.js` exists and does not contain the string `zod`.
- [ ] **Step 6: Commit** — `feat(protocol): add the plugin scope chain as one zod-free rule`.

### Task B2: Schema — `PluginScopeLevel`, `PluginScope`, contribution fields, `supportedLevels`

**Files:**
- Modify: `packages/protocol/src/plugins.ts`
- Modify: `packages/protocol/schema/emit.test.ts` (census `432` → `434`), `packages/protocol/schema/vectors.test.ts` (`442` → `444`), `packages/protocol/schema/README.md` (the same digits)
- Regenerate: `packages/protocol/schema/generated/*.json` (`pnpm --filter @cadre/protocol generate`), `crates/cadre-protocol/src/generated.rs` (`cargo run -p cadre-protocol --bin generate` from `crates/`)

- [ ] **Step 1: Write the failing schema test** in `packages/protocol/src/plugins.test.ts` (create if absent):

```ts
import { describe, expect, it } from "vitest";
import { PluginContributionEditor, PluginContributionService, PluginContributionTheme, PluginManifest, PluginPermission, PluginScope } from "./plugins.js";

describe("plugin scope", () => {
  it("requires scope on editor, widget and service contributions, and forbids it on a theme", () => {
    const editor = { kind: "editor", id: "x.editor", title: "X", entry: "x.html" };
    expect(PluginContributionEditor.safeParse(editor).success).toBe(false);
    expect(PluginContributionEditor.safeParse({ ...editor, scope: { min: "project", max: "session" } }).success).toBe(true);
    expect(PluginContributionService.safeParse({ kind: "service", id: "x.service", name: "X", scope: { min: "project", max: "project" } }).success).toBe(true);
    const theme = PluginContributionTheme.shape as Record<string, unknown>;
    expect("scope" in theme).toBe(false);
  });
  it("refuses min above max", () => {
    expect(PluginScope.safeParse({ min: "session", max: "project" }).success).toBe(false);
    expect(PluginScope.safeParse({ min: "app", max: "session" }).success).toBe(true);
  });
  it("declares frame, runtime and the downloads permission", () => {
    expect(PluginContributionEditor.safeParse({ kind: "editor", id: "g", title: "G", entry: "g.html", scope: { min: "project", max: "session" }, frame: "native" }).success).toBe(true);
    expect(PluginContributionService.safeParse({ kind: "service", id: "g", name: "G", scope: { min: "project", max: "session" }, runtime: "daemon" }).success).toBe(true);
    expect(PluginPermission.safeParse("downloads").success).toBe(true);
  });
  it("every bundled manifest parses", async () => {
    const fs = await import("node:fs/promises");
    for (const id of ["asset-studio", "desktop-pet", "zero-theme", "3d-previewer", "ui-studio", "godot-play"]) {
      const raw = JSON.parse(await fs.readFile(new URL(`../../../plugins/${id}/manifest.json`, import.meta.url), "utf8"));
      const parsed = PluginManifest.safeParse(raw);
      expect(parsed.success, `${id}: ${JSON.stringify(parsed.success ? "" : parsed.error.issues)}`).toBe(true);
    }
  });
});
```

- [ ] **Step 2: Run** `pnpm --filter @cadre/protocol exec vitest run src/plugins.test.ts` — expected: FAIL (`PluginScope` not exported; scope not required).
- [ ] **Step 3: Edit `plugins.ts`.** After `PluginPermission` (make it `z.enum(["network", "storage", "downloads"])` and extend its doc: `"downloads"` lets an editor frame save files from its own document -- it is the one permission that changes the iframe's sandbox`), add:

```ts
/**
 * Where a contribution can be bound. `app < machine < project < session`: each level implies the
 * ones before it (a session has a directory on a machine). See `plugin-anchors.ts` for the rule.
 */
export const PluginScopeLevel = z.enum(["app", "machine", "project", "session"]);
export type PluginScopeLevelMsg = z.infer<typeof PluginScopeLevel>;

const SCOPE_ORDER: Record<PluginScopeLevelMsg, number> = { app: 0, machine: 1, project: 2, session: 3 };

/**
 * The levels a contribution works at. `min` is what it needs to function (a directory, say); `max`
 * is the deepest binding it can make use of (a session, so it may talk to the agent). An entry
 * point standing above `min` cannot offer it; one standing below `max` opens it truncated.
 */
export const PluginScope = z.object({
  min: PluginScopeLevel,
  max: PluginScopeLevel,
}).refine((scope) => SCOPE_ORDER[scope.min] <= SCOPE_ORDER[scope.max], { message: "scope.min must not exceed scope.max" });
export type PluginScopeMsg = z.infer<typeof PluginScope>;
```

Register the refinement in `packages/protocol/schema/refinements.json` (see `fence.test.ts:20-40` for the format; copy an existing entry). Then add to `PluginContributionEditor`: `scope: PluginScope,` and `/** \`native\` frames keep a host-managed native view alive and are retained across tab switches. */ frame: z.enum(["iframe", "native"]).optional(),`. To `PluginContributionWidget`: `scope: PluginScope,`. To `PluginContributionService`: `scope: PluginScope,` and `/** \`daemon\` services run inside cadred itself and need no Node runtime. */ runtime: z.enum(["node", "daemon"]).optional(),`. Leave `PluginContributionTheme` alone. In `PluginContextRef`'s doc comment replace the "mutually exclusive" sentence with: `A session call may carry its directory too; the daemon takes a session's directory from the session itself and ignores workspacePath at that level.` Add to `MachinePluginsResult`: `/** The levels this daemon serves. Absent on older daemons: read supportsProjectContext, then assume ["session"]. */ supportedLevels: z.array(PluginScopeLevel).optional(),`.

- [ ] **Step 4: Update the six manifests.** Add to each `editor`/`widget`/`service` contribution the `scope` from the spec table (`desktop-pet` widget `app/app`; `3d-previewer` editor `project/project`; `asset-studio`, `ui-studio`, `godot-play` editor+service `project/session`). `godot-play` editor gets `"frame": "native"`, its service `"runtime": "daemon"`. `asset-studio` `permissions` gains `"downloads"`.
- [ ] **Step 5: Regenerate and fix censuses.** `pnpm --filter @cadre/protocol generate`; update the three census numbers (`emit.test.ts` ×2, `vectors.test.ts`, `README.md`) by +2 (`PluginScopeLevel`, `PluginScope`). Run `pnpm --filter @cadre/protocol test` — expected: PASS (if a census number is off, the failure prints the actual; use it). Then from `crates/`: `cargo run -p cadre-protocol --bin generate`, then `cargo test -p cadre-protocol` — expected: PASS (`generated_fresh` green).
- [ ] **Step 6: Build** `pnpm --filter @cadre/protocol build` (the client reads `dist` — memory `gui-runs-built-protocol`).
- [ ] **Step 7: Commit** — `feat(protocol): declare plugin contribution scope, frame, runtime and downloads`.

### Task B3: Rust — `plugin_anchors.rs`, the dispatch check, `supportedLevels`, `resolve_context` by level

**Files:**
- Create: `crates/cadre-protocol/src/plugin_anchors.rs`; Modify: `crates/cadre-protocol/src/lib.rs` (`pub mod plugin_anchors;`)
- Modify: `crates/cadred/src/plugins.rs` (`supported_levels`, `refuse_below_scope`, relay branch), `crates/cadred/src/host.rs:901-919`, `crates/cadred/src/asset_studio/authz.rs:79-92`

- [ ] **Step 1: Failing Rust tests.** In `plugin_anchors.rs`:

```rust
//! The Rust twin of `packages/protocol/src/plugin-anchors.ts`. Keep the two in step.
//!
//! On the wire `machine_id` is required, so the chain can never be broken here: the level is
//! `Session` if a session is named, else `Project` if a directory is, else `Machine`.

use crate::generated::{PluginContextRef, PluginContribution, PluginManifest, PluginScope, PluginScopeLevel};

#[must_use]
pub fn plugin_level_of(context: &PluginContextRef) -> PluginScopeLevel {
    if context.session_id.as_deref().is_some_and(|s| !s.trim().is_empty()) {
        PluginScopeLevel::Session
    } else if context.workspace_path.as_deref().is_some_and(|p| !p.trim().is_empty()) {
        PluginScopeLevel::Project
    } else {
        PluginScopeLevel::Machine
    }
}

#[must_use]
pub fn level_rank(level: PluginScopeLevel) -> u8 {
    match level {
        PluginScopeLevel::App => 0,
        PluginScopeLevel::Machine => 1,
        PluginScopeLevel::Project => 2,
        PluginScopeLevel::Session => 3,
    }
}

#[must_use]
pub fn level_at_least(level: PluginScopeLevel, floor: PluginScopeLevel) -> bool {
    level_rank(level) >= level_rank(floor)
}

/// The declared scope of one contribution, or `None` for a theme or an unknown id.
#[must_use]
pub fn contribution_scope(manifest: &PluginManifest, contribution_id: &str) -> Option<PluginScope> {
    manifest.contributions.iter().find_map(|c| match c {
        PluginContribution::PluginContributionEditor(e) if e.id == contribution_id => Some(e.scope.clone()),
        PluginContribution::PluginContributionWidget(w) if w.id == contribution_id => Some(w.scope.clone()),
        PluginContribution::PluginContributionService(s) if s.id == contribution_id => Some(s.scope.clone()),
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(session: Option<&str>, path: Option<&str>) -> PluginContextRef {
        PluginContextRef { machine_id: "m".into(), session_id: session.map(Into::into), workspace_path: path.map(Into::into) }
    }

    #[test]
    fn the_level_is_the_deepest_link_present() {
        assert_eq!(plugin_level_of(&ctx(None, None)), PluginScopeLevel::Machine);
        assert_eq!(plugin_level_of(&ctx(None, Some("/p"))), PluginScopeLevel::Project);
        assert_eq!(plugin_level_of(&ctx(Some("s"), Some("/p"))), PluginScopeLevel::Session);
        assert_eq!(plugin_level_of(&ctx(Some("s"), None)), PluginScopeLevel::Session);
        assert_eq!(plugin_level_of(&ctx(Some(" "), None)), PluginScopeLevel::Machine);
    }

    #[test]
    fn levels_order_app_machine_project_session() {
        assert!(level_at_least(PluginScopeLevel::Session, PluginScopeLevel::Project));
        assert!(!level_at_least(PluginScopeLevel::Machine, PluginScopeLevel::Project));
    }
}
```

(Check the generated enum variant names in `generated.rs` after B2 — the generator may emit `App`/`Machine`/… or a different casing; use what it emits.) Run `cargo test -p cadre-protocol plugin_anchors` — expected: PASS once `lib.rs` declares the module.

- [ ] **Step 2: Failing daemon test** in `crates/cadred/src/plugins.rs` `mod tests`, next to `over_a_relay_a_disabled_plugin_is_not_routed…` (`:1811`), modelled on it: enable asset-studio, send a `PluginCall` with `context: PluginContextRef { machine_id, session_id: None, workspace_path: None }` (machine level) to `asset-studio.service`, and assert the reply is a `plugin.error` whose message is `"2D Asset Studio needs a project directory or a chat for this call."`. Add a second assertion that the same call with `workspace_path: Some(dir)` is *not* refused by this check (it will be refused later by authz because the dir is not granted — assert the message differs from the scope sentence). Run `cargo test -p cadred plugins::tests` — expected: the new test FAILS (call is routed, not refused).
- [ ] **Step 3: Implement the check.** In `plugins.rs` add:

```rust
/// The sentence a call below its contribution's `scope.min` is refused with, or `None` to admit.
///
/// Checked after the enabled bit and before the service sees the call, on both surfaces: a client
/// cannot call a project service with bare machine anchors, whatever else it is allowed to do.
#[must_use]
pub fn scope_refusal(call: &PluginCall) -> Option<String> {
    use cadre_protocol::plugin_anchors::{contribution_scope, level_at_least, plugin_level_of};
    let manifest = bundled_manifests().into_iter().find(|m| m.id == call.plugin_id)?;
    let scope = contribution_scope(&manifest, &call.contribution_id)?;
    if level_at_least(plugin_level_of(&call.context), scope.min) {
        return None;
    }
    let needs = match scope.min {
        cadre_protocol::generated::PluginScopeLevel::Session => "a chat",
        cadre_protocol::generated::PluginScopeLevel::Project => "a project directory or a chat",
        _ => "a machine",
    };
    Some(format!("{} needs {needs} for this call.", plugin_name(&call.plugin_id)))
}
```

In `host.rs:905-912` and the relay branch at `plugins.rs:~817`, immediately after the enabled refusal: `if let Some(message) = crate::plugins::scope_refusal(call) { service.refuse(service_ctx.as_ref(), call, &message); return; }` (mirror the relay branch's own reply shape). Set `supported_levels: Some(vec![PluginScopeLevel::Machine, PluginScopeLevel::Project, PluginScopeLevel::Session])` wherever `supports_project_context: Some(true)` is built (`plugins.rs:361`, and any second site `rg supports_project_context crates/cadred/src` names). Run the tests — expected: PASS.
- [ ] **Step 4: `authz.rs`.** Replace the tuple match in `resolve_context` with:

```rust
        use cadre_protocol::generated::PluginScopeLevel;
        match cadre_protocol::plugin_anchors::plugin_level_of(context) {
            // The session's own directory is authoritative; a `workspace_path` beside it is not compared.
            PluginScopeLevel::Session => self.resolve(context.session_id.as_deref().unwrap_or_default(), requester, access).await,
            PluginScopeLevel::Project => self.resolve_path(context.workspace_path.as_deref().unwrap_or_default(), requester, access).await,
            // Refused upstream by `scope_refusal` for every bundled service; kept as the defensive answer.
            PluginScopeLevel::Machine | PluginScopeLevel::App => Err(StudioError::recoverable(
                "WORKSPACE_REQUIRED", "This call needs a project directory or a chat.",
            )),
        }
```

Update the `project_tests` case at `:148-149`: a context with both `session_id` and `workspace_path` is now a *session* call; assert it fails with denial `session-unknown` (NoSessions), not the old exclusivity error. Run `cargo test -p cadred asset_studio` — expected: PASS.
- [ ] **Step 5: Whole Rust suite.** From `crates/`: `CADRE_LIVE_RELAY=skip cargo test --workspace --locked --no-fail-fast` (the change touches no relay authorization, so the skip is allowed per CLAUDE.md). Expected: PASS.
- [ ] **Step 6: Commit** — `feat(cadred): refuse plugin calls below a contribution's scope and advertise levels`.

### Task B4: Client scope helpers and the bundled-manifest fallback

**Files:**
- Modify: `packages/client/src/workbench/pluginBundles.ts` — import the six `manifest.json` files; `pluginFrameSandbox(permissions)`; `bundledPluginManifest(pluginId)`
- Create: `packages/client/src/workbench/pluginScope.ts` + `pluginScope.test.ts`
- Modify: `packages/client/src/workbench/pluginContext.ts` — new validity rule

- [ ] **Step 1: Failing tests** `pluginScope.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { contributionScope, contributionOffered } from "./pluginScope.js";

const studio: MachinePluginStateMsg = {
  enabled: true,
  manifest: { id: "asset-studio", name: "2D Asset Studio", version: "1", permissions: [], contributions: [
    { kind: "editor", id: "asset-studio.editor", title: "2D Asset Studio", entry: "x.html", scope: { min: "project", max: "session" } },
  ] },
};
const legacy: MachinePluginStateMsg = { enabled: true, manifest: { ...studio.manifest, contributions: [
  { kind: "editor", id: "asset-studio.editor", title: "2D Asset Studio", entry: "x.html" } as never,
] } };
const unknownLegacy: MachinePluginStateMsg = { enabled: true, manifest: { id: "someone-else", name: "?", version: "1", permissions: [], contributions: [
  { kind: "editor", id: "e", title: "E", entry: "e.html" } as never,
] } };

describe("contributionScope", () => {
  it("reads the declared scope", () => {
    expect(contributionScope(studio.manifest, "asset-studio.editor")).toEqual({ min: "project", max: "session" });
  });
  it("completes an unscoped roster entry from the bundled manifest of the same plugin", () => {
    expect(contributionScope(legacy.manifest, "asset-studio.editor")).toEqual({ min: "project", max: "session" });
  });
  it("treats an unscoped, unbundled contribution as session-only -- the only level an old daemon served", () => {
    expect(contributionScope(unknownLegacy.manifest, "e")).toEqual({ min: "session", max: "session" });
  });
  it("has no scope for a theme or an unknown id", () => {
    expect(contributionScope(studio.manifest, "nope")).toBeUndefined();
  });
});

describe("contributionOffered", () => {
  it("offers a contribution to any level at or above its min", () => {
    expect(contributionOffered(studio, "asset-studio.editor", "session")).toBe(true);
    expect(contributionOffered(studio, "asset-studio.editor", "project")).toBe(true);
    expect(contributionOffered(studio, "asset-studio.editor", "machine")).toBe(false);
  });
  it("offers nothing from a disabled plugin", () => {
    expect(contributionOffered({ ...studio, enabled: false }, "asset-studio.editor", "session")).toBe(false);
  });
});
```

- [ ] **Step 2: Run** `pnpm --filter @cadre/client exec vitest run src/workbench/pluginScope.test.ts` — FAIL.
- [ ] **Step 3: `pluginBundles.ts`.** Add JSON imports (`resolveJsonModule` is needed in `packages/client/tsconfig.json` if not already on; check) and a manifest table:

```ts
import assetStudioManifest from "../../../../plugins/asset-studio/manifest.json";
import desktopPetManifest from "../../../../plugins/desktop-pet/manifest.json";
import uiStudioManifest from "../../../../plugins/ui-studio/manifest.json";
import threeDPreviewerManifest from "../../../../plugins/3d-previewer/manifest.json";
import godotPlayManifest from "../../../../plugins/godot-play/manifest.json";
import zeroThemeManifest from "../../../../plugins/zero-theme/manifest.json";
import type { PluginManifestMsg } from "@cadre/protocol";

/**
 * The manifests this build ships frames for -- the same files the daemon embeds. This is what gives
 * an `app`-level plugin a manifest with no daemon in reach, and what completes a roster entry from
 * a daemon whose manifests predate `scope`.
 */
const MANIFESTS: ReadonlyMap<string, PluginManifestMsg> = new Map(
  [assetStudioManifest, desktopPetManifest, uiStudioManifest, threeDPreviewerManifest, godotPlayManifest, zeroThemeManifest]
    .map((manifest) => [manifest.id, manifest as PluginManifestMsg] as const),
);
export function bundledPluginManifest(pluginId: string): PluginManifestMsg | undefined {
  return MANIFESTS.get(pluginId);
}
```

Replace `pluginFrameSandbox(pluginId, contributionId)` with:

```ts
/**
 * The `sandbox` tokens a frame is created with: `allow-scripts` always, never `allow-same-origin`,
 * and `allow-downloads` only for a plugin whose manifest declares the `downloads` permission -- the
 * one permission that changes what the frame can do, and the first consumer `permissions` has had.
 */
export function pluginFrameSandbox(permissions: readonly string[]): string {
  return permissions.includes("downloads") ? "allow-scripts allow-downloads" : "allow-scripts";
}
```

Update its existing test in `pluginBundles.test.ts` (or `pluginPane.test.ts`, wherever `pluginFrameSandbox` is asserted) to pass permissions. Remove the now-unused contract imports only if nothing else in the file uses them (the `BUNDLES` map still does).

- [ ] **Step 4: `pluginScope.ts`:**

```ts
import type { MachinePluginStateMsg, PluginManifestMsg, PluginScopeMsg } from "@cadre/protocol";
import { pluginLevelAtLeast, type PluginScopeLevel } from "@cadre/protocol";
import { bundledPluginManifest } from "./pluginBundles.js";

const SESSION_ONLY: PluginScopeMsg = { min: "session", max: "session" };

function declaredScope(manifest: PluginManifestMsg, contributionId: string): PluginScopeMsg | undefined | null {
  const contribution = manifest.contributions.find((c) => c.id === contributionId);
  if (!contribution || contribution.kind === "theme") return undefined;
  return (contribution as { scope?: PluginScopeMsg }).scope ?? null;
}

/**
 * The scope of one contribution: declared by the roster's manifest; else by this build's bundled
 * copy of the same plugin's manifest (a daemon that predates `scope`); else `session..session`,
 * the only level such a daemon served. `undefined` for a theme or an unknown id.
 */
export function contributionScope(manifest: PluginManifestMsg, contributionId: string): PluginScopeMsg | undefined {
  const declared = declaredScope(manifest, contributionId);
  if (declared === undefined) return undefined;
  if (declared !== null) return declared;
  const bundled = bundledPluginManifest(manifest.id);
  const fallback = bundled ? declaredScope(bundled, contributionId) : null;
  return fallback ?? SESSION_ONLY;
}

/** Whether an entry point standing at `level` may offer this contribution. */
export function contributionOffered(plugin: MachinePluginStateMsg, contributionId: string, level: PluginScopeLevel): boolean {
  if (!plugin.enabled) return false;
  const scope = contributionScope(plugin.manifest, contributionId);
  return scope !== undefined && pluginLevelAtLeast(level, scope.min);
}
```

- [ ] **Step 5: `pluginContext.ts`.** Replace `validPluginScope` body with:

```ts
import { pluginLevelOf, samePluginAnchors, type PluginAnchors } from "@cadre/protocol";

/** Scope is host-bound: a frame cannot choose another connection or anchor in its payload. */
export interface PluginScope extends PluginAnchors {
  contextId?: string;
}

/** A well-formed chain (`pluginLevelOf` is defined) with a non-empty `contextId` when one is present. */
export function validPluginScope(value: PluginScope): boolean {
  const nonempty = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0;
  return (value.contextId === undefined || nonempty(value.contextId)) && pluginLevelOf(value) !== undefined;
}

export function samePluginScope(a: PluginScope, b: PluginScope): boolean {
  return samePluginAnchors(a, b) && a.contextId === b.contextId;
}

export function pluginScopeKey(scope: PluginScope): string {
  return JSON.stringify([scope.contextId ?? "", scope.machineId ?? "", pluginLevelOf(scope) ?? "", scope.workspacePath ?? "", scope.sessionId ?? ""]);
}
```

Note `samePluginScope` now compares `machineId` too (it is an anchor). Every caller that also compared `machineId` separately keeps working; the pane's `pluginEditorMatches` can drop its own `machineId` clause or keep it — keep it, it is harmless. Update `pluginContext`'s tests (`packages/client/src/workbench/pluginContext.test.ts` if present, else the assertions in `pluginPane.test.ts` that exercise the XOR): a ref with both `sessionId` and `workspacePath` is now **valid**; a ref with `workspacePath` and no `contextId` is now valid too (contextId is filled by the resolver); `{ pluginId, contributionId }` with no anchors is valid (`app`).

- [ ] **Step 6: Run** `pnpm --filter @cadre/client exec vitest run src/workbench` — expected: PASS after updating the XOR assertions. Commit — `feat(desktop): read plugin contribution scope with a bundled-manifest fallback`.

### Task B5: The pane keys on declared fields

**Files:**
- Modify: `packages/client/src/workbench/pluginPane.ts`
- Test: `packages/client/src/workbench/pluginPane.test.ts`

- [ ] **Step 1: Failing test** — in `pluginPane.test.ts`, find the case that asserts the created iframe's `sandbox` attribute (search `allow-downloads`); change its roster fixture so the plugin's manifest `permissions` includes `"downloads"` and assert `sandbox === "allow-scripts allow-downloads"`; add a sibling fixture without it asserting `"allow-scripts"`. Run — FAIL (the pane still passes ids).
- [ ] **Step 2: `createFrame`** — `iframe.setAttribute("sandbox", pluginFrameSandbox(framePermissions(target)));` with

```ts
/** The permissions the frame's sandbox is computed from: the roster's manifest, else the bundled one. */
function framePermissions(target: PluginFrameTarget): readonly string[] {
  const rosterMachine = target.rosterMachineId ?? target.machineId;
  const manifest = (rosterMachine ? machinePlugin(rosterMachine, target.pluginId)?.manifest : undefined) ?? bundledPluginManifest(target.pluginId);
  return manifest?.permissions ?? [];
}
```

(`machinePlugin` from `pluginRegistry.ts`, `bundledPluginManifest` from `pluginBundles.ts`.)

- [ ] **Step 3: `PluginFrameTarget`** — make `machineId` optional (an `app` frame has none) and add `/** The machine whose roster gates this frame when the frame itself has no machine anchor (PR 1's transitional rule for app-level widgets). */ rosterMachineId?: string;`. Every `pluginContributionStatus(target.machineId, …)` in the controller becomes `pluginContributionStatus(target.rosterMachineId ?? target.machineId, …)`, and a target with neither (`app` frame with no gate) reads as `"enabled"` when `bundledPluginManifest` declares the contribution — write a tiny helper `frameStatus(target)` for this and use it in `reconcile`, `canWriteNow`, and the close-handler check.
- [ ] **Step 4: The native branch** — in `PluginEditorPane.setInput`, replace `input.pluginId === "godot-play" && input.contributionId === "godot-play.editor"` with `frameKindOf(input) === "native"`:

```ts
function frameKindOf(input: { machineId?: string; pluginId: string; contributionId: string }): "iframe" | "native" {
  const manifest = (input.machineId ? machinePlugin(input.machineId, input.pluginId)?.manifest : undefined) ?? bundledPluginManifest(input.pluginId);
  const contribution = manifest?.contributions.find((c) => c.id === input.contributionId);
  return contribution?.kind === "editor" && contribution.frame === "native" ? "native" : "iframe";
}
```

Rename `godotFrames`/`activeGodot`/`godotParent`/`disposeGodot` to `nativeFrames`/`activeNative`/`nativeParent`/`disposeNative` and reword their comments to speak of native frames. `registerGodotPlayFrame` stays where it is (it is Godot's own module deciding whether the frame is its own; the pane no longer names the id).
- [ ] **Step 5: `open`** — `machineId` moves into the ref (`open(ref: PluginPaneRef & { title: string })`; keep a thin overload for existing callers for one task if it eases the diff, then remove it in B8). The `validPluginScope` throw message becomes `"A plugin needs a well-formed scope: a chat or a directory must name its machine."`. The `"disabled"` early return reads the gate the same way `frameStatus` does.
- [ ] **Step 6: Run** `pnpm --filter @cadre/client exec vitest run src/workbench/pluginPane.test.ts` — PASS. Commit — `refactor(desktop): key plugin frame behaviour on declared manifest fields`.

### Task B6: Bridge, client and frame runtime accept the chain

**Files:**
- Modify: `packages/client/src/workbench/pluginBridge.ts` (`PluginBridgeIdentity.machineId` optional; shape checks at `:405-413`, `:427-438` use `validPluginScope`; `guard` at `:767-782` — `machineId` comparison stays, `undefined === undefined` is fine)
- Modify: `packages/client/src/plugins/pluginClient.ts` — `PluginIdentity.machineId` stays **required** (a call always targets a machine); `call()` throws `"A plugin call needs a machine."` if absent at runtime
- Modify: `plugins/frame-runtime/index.ts`, `plugins/frame-runtime/package.json`
- Test: `packages/client/src/workbench/pluginBridge.test.ts`, `plugins/frame-runtime` has no tests — add `packages/client/src/plugins/frameRuntimeIdentity.test.ts`

- [ ] **Step 1: Failing test** `frameRuntimeIdentity.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { CadreBridge } from "@cadre/plugin-frame-runtime";

/** Drive `connect` with a synthetic init message from `window.parent`. */
async function connectWith(identity: Record<string, unknown>): Promise<CadreBridge | undefined> {
  const bridge = new CadreBridge({ label: "test" });
  const channel = new MessageChannel();
  const connected = bridge.connect();
  const settled = Promise.race([connected.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 50))]);
  window.dispatchEvent(new MessageEvent("message", { data: { type: "cadre-plugin-bridge.init", ...identity }, ports: [channel.port1], source: window.parent }));
  return (await settled) ? bridge : undefined;
}

describe("frame runtime identity", () => {
  const base = { pluginId: "p", contributionId: "c", instanceId: "i" };
  it("accepts every level of the chain and exposes it", async () => {
    expect((await connectWith({ ...base }))?.level).toBe("app");
    expect((await connectWith({ ...base, machineId: "m" }))?.level).toBe("machine");
    expect((await connectWith({ ...base, machineId: "m", workspacePath: "/p" }))?.level).toBe("project");
    expect((await connectWith({ ...base, machineId: "m", workspacePath: "/p", sessionId: "s" }))?.level).toBe("session");
  });
  it("refuses a broken chain", async () => {
    expect(await connectWith({ ...base, sessionId: "s" })).toBeUndefined();
    expect(await connectWith({ ...base, machineId: "" })).toBeUndefined();
  });
});
```

(`window.parent === window` at the top level in jsdom, so `event.source === window.parent` holds.) Run — FAIL (`level` undefined; the XOR refuses `app`).

- [ ] **Step 2: `frame-runtime/index.ts`** — `import { pluginLevelOf, type PluginScopeLevel } from "@cadre/protocol/plugin-anchors";`; make `BridgeIdentity.machineId` optional; replace the `session`/`project` XOR in `connect` with `if (pluginLevelOf(value) === undefined) return;` (keep the three required-string checks for `pluginId`, `contributionId`, `instanceId`); add `get level(): PluginScopeLevel { return pluginLevelOf(this.identityValue ?? {}) ?? "app"; }`. `plugins/frame-runtime/package.json` gains `"dependencies": { "@cadre/protocol": "workspace:*" }`; run `pnpm install`.
- [ ] **Step 3: `pluginBridge.ts`** — the two shape checks already end in `validPluginScope(r)`; `machineId` becomes optional in the shape check (`typeof r.machineId === "string" || r.machineId === undefined`). Update `pluginBridge.test.ts` cases that assert the XOR (search `workspacePath` in that file) to the chain rule.
- [ ] **Step 4: Run** `pnpm --filter @cadre/client exec vitest run src/workbench/pluginBridge.test.ts src/plugins/frameRuntimeIdentity.test.ts` — PASS. Also `pnpm --filter @cadre/client build` once, and confirm each `dist-plugin/*.html` grew by well under 10 KB (the anchors module, not zod). Commit — `feat(desktop): let plugin frames learn their scope level`.

### Task B7: Host runtime writability by level; the pet observes the active session

**Files:**
- Modify: `packages/client/src/plugins/hostInstall.ts:70-86` (`pluginWorkspace`, `pluginTargetWritable`), `:208-210` (`canWrite` signature accepts `machineId?: string`)
- Modify: `packages/client/src/plugins/desktopPetBridge.ts:55-61`
- Modify: `packages/client/src/components/PluginWidgetLayer.tsx`
- Test: `packages/client/src/plugins/hostInstall.test.ts`, `desktopPetBridge.test.ts` (if present), `PluginWidgetLayer.test.tsx` (create)

- [ ] **Step 1: Failing tests.** In `hostInstall.test.ts` add: `pluginTargetWritable(state, { machineId: "m", workspacePath: "/p", sessionId: "s", … })` (session level with its directory) equals the session-only answer; `pluginTargetWritable(state, { pluginId, contributionId })` (app level) is `true`; `pluginWorkspace(state, appIdentity)` is `undefined`. In a new `PluginWidgetLayer.test.tsx`, render the layer with two sessions on one machine and assert that switching `activeSessionId` does **not** unmount/remount the widget's `[data-cadre-plugin-widget]` host (same DOM node identity) — this is the "no reload on chat switch" behaviour. Run — FAIL.
- [ ] **Step 2: `hostInstall.ts`:**

```ts
/** A project pane keeps its original directory; selecting another project never retargets it. */
export function pluginWorkspace(state: PluginWriteState, identity: PluginIdentity): string | undefined {
  if (identity.contextId !== undefined && identity.contextId !== state.active.contextId) return undefined;
  switch (pluginLevelOf(identity)) {
    case "session": return pluginSessionWorkspace(state, identity.machineId, identity.sessionId!);
    case "project": {
      const machine = state.machines?.get(identity.machineId);
      return machine && machine.online !== false ? identity.workspacePath : undefined;
    }
    default: return undefined;
  }
}

export function pluginTargetWritable(state: PluginWriteState, identity: PluginIdentity): boolean {
  if (identity.contextId !== undefined && identity.contextId !== state.active.contextId) return false;
  switch (pluginLevelOf(identity)) {
    case "app": return true;                 // nothing to write to a machine; the frame's own state is its own
    case "session": return pluginSessionWritable(state, identity.sessionId!);
    case "project":
      if (!pluginWorkspace(state, identity)) return false;
      return isWritable(machineAccessState(state.machineAccess?.get(identity.machineId), state.relayScoped ?? false, state.machineAccessStatus ?? "pending"));
    case "machine":
      return isWritable(machineAccessState(state.machineAccess?.get(identity.machineId), state.relayScoped ?? false, state.machineAccessStatus ?? "pending"));
    default: return false;                   // a broken chain writes nothing
  }
}
```

`PluginIdentity.machineId` is required for calls; for `canWrite` the runtime signature becomes `canWrite(machineId: string | undefined, sessionId?, workspacePath?, contextId?)` and builds the identity with `machineId: machineId ?? ""` **only** into a local `PluginAnchors` for `pluginLevelOf` — write a small `pluginTargetWritableAnchors(state, anchors & {contextId?})` used by both to avoid the empty-string trick. `pluginAgentSessions` keeps requiring `workspacePath` and now also accepts a session-level identity (its own session is the only candidate).

- [ ] **Step 3: `desktopPetBridge.ts`** — `register(PET_STATE, (_params, identity) => { const state = source.getState(); const sessionId = identity.sessionId ?? state.activeSessionId; const machineId = identity.machineId ?? (sessionId ? state.sessions.get(sessionId)?.machineId : undefined); return petStateFor(state, machineId ?? "", sessionId ?? "", dark()); })`. `DesktopPetStateSource` gains `activeSessionId?: string`.
- [ ] **Step 4: `PluginWidgetLayer.tsx`** — the target becomes `{ pluginId, contributionId, rosterMachineId: machineId, title }` (no `sessionId`, no `machineId`); the `useEffect` deps drop `target.sessionId`/`machineId` and add `target.rosterMachineId`; `pluginWidgetActions(plugins)` filters with `contributionOffered(plugin, id, "app")` — an `app`-scoped widget. (A widget whose manifest says `min: "session"` would not be offered here — none exists.)
- [ ] **Step 5: Run** the three test files — PASS. Commit — `feat(desktop): decide plugin writability by scope level; the pet follows the active chat`.

### Task B8: The resolver, the picker, and thin entry points

**Files:**
- Create: `packages/client/src/components/pluginTarget.ts`, `PluginTargetDialog.tsx`, `openPlugin.ts`, `openPlugin.test.ts`
- Modify: `pluginHeaderActions.ts`, `SessionHeader.tsx:331-348`, `PluginSidebar.tsx`, `workspacePages/PluginStorePage.tsx` (`openStandalone`/`openPlugin`/`needsNode`/`canOpen`), `AppShell.tsx:606` (mount the dialog)
- Delete: `packages/client/src/components/pluginProjects.ts`
- Test: `pluginHeaderActions.test.ts`, `PluginSidebar.test.tsx`, `PluginStorePage.test.tsx`

- [ ] **Step 1: `pluginTarget.ts`** — copy the shape of `plugins/agentTarget.ts` (module singleton, 120 s timeout, `finish` idempotent, `useSyncExternalStore` subscription) with:

```ts
export interface PluginTargetOption { key: string; title: string; subtitle?: string }
export interface PluginTargetRequest {
  /** What is being chosen, for the dialog's heading: the missing link. */
  link: "machine" | "project" | "session";
  pluginTitle: string;
  options: PluginTargetOption[];
  finish(key?: string): void;
}
export function choosePluginTarget(link, pluginTitle, options, signal?): Promise<string | undefined>
export function pluginTargetRequest(): PluginTargetRequest | undefined
export function onPluginTargetRequest(listener: () => void): () => void
```

- [ ] **Step 2: `PluginTargetDialog.tsx`** — a `Dialog` (same imports as `PluginSidebar.tsx:10`) listing `request.options` as buttons (title + subtitle, the sidebar's existing button markup at `:74-77`), heading `t("workspace.pluginSidebar.chooseTarget")`, description `request.pluginTitle`; closing calls `finish()`. Mount it in `AppShell.tsx` beside `PluginAgentTargetDialog`. It cancels when `active.contextId` changes, as the agent dialog does.
- [ ] **Step 3: Failing resolver tests** `openPlugin.test.ts` — build a minimal `store` stub (`getState()` returning `machines`, `sessions`, `projects`, `active`) and a fake `api.open` recorder injected through a `deps` parameter (so the test does not touch VS Code):

```ts
it("truncates to the contribution's max", async () => {
  // 3d-previewer is project..project; the session header supplies a session.
  await openPlugin(deps, previewer, { machineId: "m", workspacePath: "/p", sessionId: "s" });
  expect(opened[0]!.ref).toMatchObject({ machineId: "m", workspacePath: "/p" });
  expect(opened[0]!.ref.sessionId).toBeUndefined();
});
it("opens at the entry point's level when within range", async () => {
  await openPlugin(deps, studio, { machineId: "m", workspacePath: "/p", sessionId: "s" });
  expect(opened[0]!.ref).toMatchObject({ machineId: "m", workspacePath: "/p", sessionId: "s" });
});
it("prompts for the missing project when below min, and re-checks after the pick", async () => {
  const pending = openPlugin(deps, studio, { machineId: "m" });     // machine level; studio needs project
  expect(pluginTargetRequest()?.link).toBe("project");
  pluginTargetRequest()!.finish(JSON.stringify(["m", "/p"]));
  expect(await pending).toBe("opened");
  expect(opened[0]!.ref).toMatchObject({ machineId: "m", workspacePath: "/p" });
});
it("refuses when the plugin is not offerable at that level and never prompts", async () => {
  expect(await openPlugin(deps, { ...studio, enabled: false }, { machineId: "m", workspacePath: "/p" })).toEqual({ refused: "disabled-on-machine" });
  expect(pluginTargetRequest()).toBeUndefined();
});
it("cancels when the picker is dismissed", async () => {
  const pending = openPlugin(deps, studio, { machineId: "m" });
  pluginTargetRequest()!.finish(undefined);
  expect(await pending).toBe("cancelled");
  expect(opened).toHaveLength(0);
});
```

- [ ] **Step 4: `openPlugin.ts`:**

```ts
import type { MachinePluginStateMsg, PluginScopeLevelMsg } from "@cadre/protocol";
import { minPluginLevel, pluginLevelAtLeast, pluginLevelOf, truncatePluginAnchors, type PluginAnchors } from "@cadre/protocol";
import { contributionScope } from "../workbench/pluginScope.js";
import { registerPluginEditor, type PluginPaneRef } from "../workbench/pluginPane.js";
import { pluginBundleUrl } from "../workbench/pluginBundles.js";
import { normalize } from "../fs/sandbox.js";
import type { SessionState } from "../store/store.js";
import { choosePluginTarget, type PluginTargetOption } from "./pluginTarget.js";

export type PluginUnavailableReason = "disabled-on-machine" | "machine-offline" | "machine-unknown" | "level-out-of-range" | "no-frame-bundle" | "daemon-too-old";
export type OpenOutcome = "opened" | "cancelled" | { refused: PluginUnavailableReason };

export interface PluginOpenAction { pluginId: string; contributionId: string; title: string }

/** Injected so the resolver is testable without the VS Code service graph. */
export interface OpenPluginDeps {
  store: { getState(): SessionState };
  open?(ref: PluginPaneRef & { title: string }): Promise<void>;
  choose?: typeof choosePluginTarget;
}

/** The levels a machine's daemon serves, with the two older wire shapes read back. */
export function machineSupportedLevels(machine: { supportedLevels?: PluginScopeLevelMsg[]; supportsProjectContext?: boolean } | undefined): PluginScopeLevelMsg[] {
  if (machine?.supportedLevels) return machine.supportedLevels;
  return machine?.supportsProjectContext ? ["project", "session"] : ["session"];
}

/** Every (machine, project directory) the active context can open a project plugin in. */
export function pluginProjectCandidates(state: SessionState, machineId?: string): PluginTargetOption[] {
  return [...state.projects.values()]
    .filter((project) => machineId === undefined || project.machineId === machineId)
    .filter((project) => state.machines.get(project.machineId)?.online !== false)
    .map((project) => ({ key: JSON.stringify([project.machineId, normalize(project.path)]), title: state.machines.get(project.machineId)?.name ?? project.machineId, subtitle: normalize(project.path) }));
}
```

(Verify the `projects` store shape — `state.projects` values carry `machineId` and `path`; if the field names differ, use the ones `pluginProjectTargets` in the deleted `pluginProjects.ts` used via `ChatListModel.hosts[].paths[].path`, reproducing that derivation.)

```ts
/**
 * Open `action` for whatever `known` anchors the entry point stands on: truncated to the
 * contribution's `max`, or -- when `known` is shallower than its `min` -- after one picker for the
 * missing link. Every entry point routes here; none decides scope on its own.
 */
export async function openPlugin(deps: OpenPluginDeps, action: PluginOpenAction, known: PluginAnchors, opts: { contextId?: string } = {}): Promise<OpenOutcome> {
  const state0 = deps.store.getState();
  const contextId = opts.contextId ?? state0.active.contextId;
  const level = pluginLevelOf(known);
  if (level === undefined) return { refused: "level-out-of-range" };

  const availability = (state: SessionState, anchors: PluginAnchors): PluginUnavailableReason | undefined => {
    if (pluginBundleUrl(action.pluginId, action.contributionId) === undefined) return "no-frame-bundle";
    const machine = anchors.machineId ? state.machines.get(anchors.machineId) : undefined;
    if (anchors.machineId && !machine) return "machine-unknown";
    if (machine?.online === false) return "machine-offline";
    const plugin = machine?.plugins?.find((p) => p.manifest.id === action.pluginId);
    if (anchors.machineId && !plugin?.enabled) return "disabled-on-machine";
    const at = pluginLevelOf(anchors)!;
    if (anchors.machineId && !machineSupportedLevels(machine).includes(at)) return "daemon-too-old";
    return undefined;
  };

  const plugin = known.machineId ? state0.machines.get(known.machineId)?.plugins?.find((p) => p.manifest.id === action.pluginId) : undefined;
  const scope = plugin ? contributionScope(plugin.manifest, action.contributionId) : undefined;
  if (!scope) return { refused: known.machineId ? "disabled-on-machine" : "level-out-of-range" };

  let anchors: PluginAnchors;
  if (pluginLevelAtLeast(level, scope.min)) {
    anchors = truncatePluginAnchors(known, minPluginLevel(level, scope.max));
  } else if (scope.min === "project" && (level === "machine" || level === "app")) {
    const options = pluginProjectCandidates(state0, known.machineId);
    if (options.length === 0) return { refused: "level-out-of-range" };
    const picked = options.length === 1 ? options[0]!.key : await (deps.choose ?? choosePluginTarget)("project", action.title, options);
    if (!picked) return "cancelled";
    const [machineId, workspacePath] = JSON.parse(picked) as [string, string];
    anchors = { machineId, workspacePath };
  } else {
    return { refused: "level-out-of-range" };   // no bundled contribution needs a chat it was not given
  }

  const state = deps.store.getState();
  if (state.active.contextId !== contextId) return "cancelled";
  const refused = availability(state, anchors);
  if (refused) return { refused };
  const machine = anchors.machineId ? state.machines.get(anchors.machineId) : undefined;
  const scopeLabel = anchors.workspacePath ? `${machine?.name ?? anchors.machineId} · ${anchors.workspacePath}` : undefined;
  const open = deps.open ?? (async (ref) => { const api = await registerPluginEditor(); await api.open(ref); });
  await open({ pluginId: action.pluginId, contributionId: action.contributionId, ...anchors, contextId, scopeLabel, title: action.title });
  return "opened";
}
```

- [ ] **Step 5: Entry points.**
  - `pluginHeaderActions.ts`: `pluginHeaderActions(plugins, level: PluginScopeLevel = "session")` filters editors with `contributionOffered(plugin, c.id, level)`; `pluginWidgetActions(plugins)` filters widgets with `contributionOffered(plugin, c.id, "app")`.
  - `SessionHeader.tsx:337-343` → `void openPlugin({ store }, action, { machineId: session.machineId, workspacePath: session.cwd, sessionId: session.sessionId });` (`store` from `useStoreApi()`).
  - `PluginSidebar.tsx`: actions = union over target machines of `pluginHeaderActions(plugins, "project")`; the button's `onClick` → `openPlugin({ store }, action, targetsFor(action).length === 1 ? { machineId, workspacePath } : { machineId: undefined })` — pass `{}` when several machines have candidates and `{ machineId }` when they are all on one machine, so the resolver's picker does the choosing; delete the sidebar's own `Dialog`, `choosing` state and `eligible`. `outdated` reads `!machineSupportedLevels(machine).includes("project")`.
  - `PluginStorePage.tsx`: delete `openStandalone` and `openPlugin` (the page's local one); one `open(plugin, editor)` → `openPlugin({ store }, action, activeSession?.machineId === machineId ? { machineId, workspacePath: activeSession.cwd, sessionId: activeSession.sessionId } : { machineId })`, setting `error` from a `{ refused }` outcome via a small `t()` map (`workspace.pluginStore.refused.<reason>` — add six keys to both catalogs) and calling `closeWorkspacePage()` on `"opened"`. `canOpen` = `plugin.enabled && !offline && !busy && editor !== undefined && contributionOffered(plugin, editor.id, activeSession?.machineId === machineId ? "session" : "machine") || pluginProjectCandidates(state, machineId).length > 0`. The `standaloneTargets` dropdown goes (the picker replaces it). `needsNode` → `plugin.manifest.contributions.some((c) => c.kind === "service" && (c.runtime ?? "node") === "node")`.
  - `git rm packages/client/src/components/pluginProjects.ts` (and its test if one exists).
- [ ] **Step 6: Tests** — update `pluginHeaderActions.test.ts` (a `project..project` editor is offered at `"project"` and `"session"`, not `"machine"`), `PluginSidebar.test.tsx` (the picker is now the shared dialog — render `PluginTargetDialog` in the test tree), `PluginStorePage.test.tsx` (one Open path). Run `pnpm --filter @cadre/client exec vitest run src/components` — PASS. Commit — `feat(desktop): one plugin resolver behind every entry point`.

### Task B9: Store, controller, `supportedLevels`

**Files:**
- Modify: `packages/client/src/store/context.ts:86` (add `supportedLevels?: PluginScopeLevelMsg[]` beside `supportsProjectContext`), `store.ts:737, 2521-2547` (`setMachinePlugins` carries it), `controller.ts:210-216, 2593, 3136` (`MachinePluginsSnapshot` carries `supportedLevels`; pass `event.supportedLevels`)
- Modify: `packages/client/src/scenarios/registry.tsx:2279` (the fixture roster advertises `supportedLevels: ["machine","project","session"]`) and `BUNDLED_PLUGIN_ROSTER` manifests gain `scope` (copy from the real manifests — or better, import them from `pluginBundles.ts`'s `bundledPluginManifest` so the fixture cannot drift)
- Test: `packages/client/src/store/pluginContext.test.ts` — extend the one case to assert `supportedLevels` lands in the response's connection only

- [ ] **Step 1: Failing test** — extend `pluginContext.test.ts`: after `setMachinePlugins(..., { supportsProjectContext: true, supportedLevels: ["machine","project","session"] }, ...)`, `machines.get("same")?.supportedLevels` equals the array and the other context's is `undefined`. Run — FAIL (type error).
- [ ] **Step 2: Implement** the plumbing listed above. Run `pnpm --filter @cadre/client typecheck` and the store tests — PASS.
- [ ] **Step 3: Commit** — `feat(desktop): carry the daemon's supported plugin levels into the machine row`.

### Task B10: Whole-suite verification, GUI check, review, PR

- [ ] **Step 1: Falsify.** Revert `scope_refusal`'s call site in `host.rs` temporarily (comment the `if let Some(message)` block) and run `cargo test -p cadred plugins::tests` — the B3 test must go RED; restore. Revert `truncatePluginAnchors` to return its input and run `openPlugin.test.ts` — "truncates to the contribution's max" must go RED; restore.
- [ ] **Step 2: Suites.** From `crates/`: `CADRE_LIVE_RELAY=skip cargo test --workspace --locked --no-fail-fast`. From the root: `pnpm test` (memory: if transport crashes with `0xC0000005` or the client fails purely from load, rerun that package alone). Then `pnpm --filter @cadre/client build` and `pnpm --filter @cadre/client test:e2e` (kill any stray vite on :3000/:3100 first — memories `second-vite-server-flakes-e2e`, `worktree-port-3100-collision`).
- [ ] **Step 3: See it.** `pnpm --filter @cadre/client screenshots`; Read the PNGs for the plugin sidebar, the session header Plugins menu, the Plugin Store and the desktop pet scenario. The menus must list the same plugins as before the change.
- [ ] **Step 4: Review loop.** Own pass over `git diff origin/main`. Independent Codex pass on the piped diff, asking specifically for: a caller still building the XOR; a place that reads `sessionId` presence to mean "may send to agent" and now sees a `project` truncation; the daemon accepting a `machine`-level call into a `project` service; the frame-runtime import pulling zod into a frame; a fixture manifest without `scope`. Triage each finding against the source; fix, re-run the affected suite.
- [ ] **Step 5: PR.** Push (`HOME=/c/Users/<you> git push -u origin plugin-scope-vocabulary`), `gh pr create` titled `feat(desktop): bind plugins by a declared scope chain` with a body naming the spec, the behaviour that did not change, the review route used and its triage; merge with `gh pr merge --squash` once `mergeable=MERGEABLE`; watch the `main` run.

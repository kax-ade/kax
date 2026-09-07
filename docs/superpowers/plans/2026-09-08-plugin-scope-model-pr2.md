# Plugin Scope Model — PR 2 (persistence and restore)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Plugin tabs survive a restart. A restored tab whose anchor is not yet available shows *why* and waits; nothing is dropped silently.

**Architecture:** A serializer for `cadre.pluginEditor` (the shape `shellPane.tsx` uses) persists the instance ref. A pure state machine, `pluginTabState`, turns what the host knows about a tab's anchors — roster, machine, session, bundle — into `live | waiting(reason) | gone(reason)`. `PluginFrameController` builds the frame only in `live`; otherwise the pane renders a `PluginTabPlaceholder` through a portal. The controller learns about machines and sessions through two new optional members of the `PluginHostRuntime` seam, because `workbench/` may not import the store.

**Spec:** `docs/superpowers/specs/2026-09-07-plugin-scope-model-design.md` §6, with one amendment recorded in Task 1.

---

### Task 1: Amend the spec — an absent session waits, an ended one is gone

The spec's `gone(session-ended)` edge fires "when the session's machine has reported a roster and the session is absent from `state.sessions`". There is no per-machine "session list arrived" marker in the store, so *absent* cannot be told apart from *not listed yet* at startup. Rule: a session **present with `status === "ended"`** (or `state === "dead"` with a vendor that refuses takeover) is `gone(session-ended)`; a session **absent** is `waiting(session-unknown)`, and the waiting placeholder offers "Reopen for project" as well, so the reader is never stuck behind a chat that was archived out of the list.

- [ ] Edit §6 of the spec accordingly and commit: `docs(desktop): an absent session waits, an ended one is gone`.

### Task 2: `pluginTabState` — the pure state machine

**Files:** Create `packages/client/src/workbench/pluginRestore.ts`, `pluginRestore.test.ts`.

```ts
export type PluginTabWaiting = "machine-unknown" | "machine-offline" | "roster-pending" | "session-unknown";
export type PluginTabGone = "disabled" | "no-bundle" | "session-ended";
export type PluginTabState = { kind: "live" } | { kind: "waiting"; reason: PluginTabWaiting } | { kind: "gone"; reason: PluginTabGone };
export interface PluginTabFacts {
  level: PluginScopeLevel;
  bundled: boolean;                           // this build ships the frame document
  roster: PluginContributionStatus;           // of the gating machine
  machine: "none" | "unknown" | "offline" | "online";
  session: "none" | "unknown" | "present" | "ended";
}
export function pluginTabState(f: PluginTabFacts): PluginTabState
```

Order of rules (first match wins): `!bundled → gone(no-bundle)`; `level === "app" → live`; `machine unknown → waiting(machine-unknown)`; `machine offline → waiting(machine-offline)`; `roster unknown → waiting(roster-pending)`; `roster disabled → gone(disabled)`; `level session && session ended → gone(session-ended)`; `level session && session unknown → waiting(session-unknown)`; else `live`. Tests: one case per rule, plus "a project tab never reaches session-ended", plus "an app tab is live with the machine unknown".

### Task 3: The seam learns about anchors

**Files:** `packages/client/src/plugins/hostRuntime.ts`, `hostInstall.ts`, `hostInstall.test.ts`.

```ts
export interface PluginAnchorState { machine: "none" | "unknown" | "offline" | "online"; session: "none" | "unknown" | "present" | "ended" }
// on PluginHostRuntime:
anchorState?(anchors: PluginAnchors & { contextId?: string }): PluginAnchorState;
onAnchorStateChanged?(listener: () => void): () => void;
```

`hostInstall` implements `anchorState` from the store (`machines.get(id)`: absent → unknown, `online === false` → offline; `sessions.get(id)`: absent → unknown, `status === "ended"` or (`state === "dead"` and `takeoverRefusal(vendor) !== undefined`) → ended; a `contextId` other than the active one → machine `unknown`) and `onAnchorStateChanged` as `store.subscribe` (listeners re-read; the controller compares the derived state before acting). Tests: the four machine answers, the three session answers, the context mismatch.

### Task 4: The controller renders a placeholder instead of nothing

**Files:** `packages/client/src/workbench/pluginPane.ts`, `pluginPane.test.ts`; create `packages/client/src/components/PluginTabPlaceholder.tsx`, `PluginTabPlaceholder.test.tsx`; i18n `en/workspace.ts`, `zh-CN/workspace.ts`.

- `PluginFrameController` gets a constructor option `placeholder?: { show(state: Exclude<PluginTabState, {kind:"live"}>, target: PluginFrameTarget): void; hide(): void }`. `reconcile` computes `pluginTabState` from `frameStatus`, `pluginBundleUrl`, and `pluginHostRuntime()?.anchorState?.(...)` (absent seam → `machine: "online"`, `session: "present"` so the widget layer and existing tests behave as before). `live` → build the frame (existing path) and `placeholder.hide()`; otherwise tear the frame down and `placeholder.show(state, target)`. It subscribes to `onAnchorStateChanged` beside `onMachinePluginsChanged`. **`closeTab` is no longer called for a disabled roster** — `gone(disabled)` shows instead; `closeRejectedTabs` and its subscription go. The frame's own close request still closes.
- `PluginTabPlaceholder` (components/): props `{ state, title, machineName?, directory?, level, canReopenForProject, onReopenForProject(), onOpenStore(), onClose() }`. Copy: waiting → "Waiting for ‹machine› to come online" / "Waiting for ‹machine›'s plugins" / "Waiting for the chat"; gone → "‹title› is turned off on ‹machine›" (Open Plugin Store) / "This build of CADRE cannot show ‹title›" (Close) / "The chat this tab belonged to has ended" (Reopen for project ‹dir› when `canReopenForProject`, Close). `role="status"` for waiting, `role="alert"` for gone; `data-cadre-plugin-placeholder={state.kind}` and `data-cadre-plugin-reason` for tests.
- The pane mounts it through `addPortal(host, <PluginTabPlaceholder …/>)` and updates/disposes with the frame. `onReopenForProject` calls `openPlugin({ store }, action, { machineId, workspacePath })` then closes this tab; `canReopenForProject` = `scope.min` allows `project` and the ref has a `workspacePath`. `onOpenStore` → `openPluginStore(machineId)`.

### Task 5: The serializer

**Files:** `packages/client/src/workbench/pluginPane.ts`, `pluginPane.test.ts`.

```ts
export interface PersistedPluginEditor { v: 1; ref: PluginEditorRef }   // pluginId, contributionId, machineId, workspacePath?, sessionId?, contextId?, title, scopeLabel?
export function serializePluginEditor(ref: PluginEditorRef): string
export function deserializePluginEditor(raw: string): PluginEditorRef | undefined  // undefined unless v===1, ids non-empty strings, validPluginScope
```

Registered with `registerEditorSerializer(PLUGIN_EDITOR_TYPE_ID, …)` beside `registerEditorPane`, `canSerialize: () => true`, `deserialize` → `new PluginEditorInput(ref)`. Replace the "**No serializer, on purpose**" comment with why there is one now. Tests: round-trip at each level; refusal of `v: 2`, of a broken chain, of a non-object.

### Task 6: e2e

**Files:** `packages/client/e2e/plugin-editor.spec.ts`, and a new `packages/client/e2e/plugin-restore.spec.ts` (`test.describe.serial` — it reloads).

- Invert "is not brought back by a reload, and leaves no empty column behind" → "is brought back by a reload, live, in its group": open the studio, reload, assert one `cadre.pluginEditor` in the layout and `[data-cadre-plugin-pane] iframe` visible.
- Rewrite "disabling the plugin closes its editor tab immediately" → "disabling the plugin removes its frame and says so in the tab": after `setMachinePluginEnabled('asset-studio', false)` the iframe count is 0, `[data-cadre-plugin-placeholder="gone"][data-cadre-plugin-reason="disabled"]` is visible with an "Open Plugin Store" button; re-enabling brings the frame back.
- `plugin-restore.spec.ts`: a project tab restored while the scenario's machine is offline shows `waiting`/`machine-offline` naming the machine, then loads when the machine comes online (`window.__cadreWorkbench` has `setMachineOnline`? if not, add one to the scenario harness); a session tab whose session is ended shows `gone`/`session-ended` with "Reopen for project", which opens a project-level tab and closes the old one.

### Task 7: Suites, review, PR

Same loop as PR 1: typecheck, client vitest, e2e on `CADRE_E2E_PORT=3177`, screenshots of a waiting and a gone placeholder (add two scenarios), own review, Codex pass on the piped diff, triage, `gh pr create` / `gh pr merge --squash`.

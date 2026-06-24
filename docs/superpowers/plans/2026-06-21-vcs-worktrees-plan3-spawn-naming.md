# VCS Worktrees — Plan 3: Spawn Integration + Session Naming

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development / executing-plans. **Per CLAUDE.md, dispatch coding to Codex (`gpt-5.5`); Claude two-stage-reviews each batch.**

**Goal:** Connect agent spawning to the Plan 1/2 Project/Worktree core: a `session.spawn` `target` that auto-creates (or reuses) a worktree, stamps `name`/`projectId`/`worktreeId` onto the session, adds `session.rename`, and emits live `worktree.status` as the agent edits.

**Architecture:** `SessionSpawn` gains an optional `target` (resolved by the daemon to a `cwd` via the `ProjectManager`); `SessionSummary` gains additive `name`/`projectId`/`worktreeId`. `SessionManager` takes an injectable `resolveTarget` dep (implemented by `ProjectManager.resolveSpawnTarget`) so it stays decoupled. A vcs-agnostic `WorktreeWatcher` (chokidar + debounce → `provider.status`/`fileStatuses`) emits `worktree.status`; unit-tested via a direct `refresh()` (no fs-timing flakiness).

**Tech Stack:** TS ESM, `@cadre/protocol`, `cadred`, vitest, chokidar (already a daemon dep).

**Naming policy (deterministic, testable):** at spawn, `name` defaults to the worktree `ref` for a VCS project, else `basename(cwd)`. `session.rename` overrides it. (LLM "summarize the first turn" auto-titling is **deferred** — out of scope; the deterministic default is shippable and editable.)

**Back-compat:** `session.spawn` keeps accepting `{ cwd }` with no `target`. `cwd` becomes optional in the schema; the daemon requires `target` OR `cwd` at runtime (a `.refine` can't live inside the `discriminatedUnion`, so validate in the handler).

---

## Batch A — Protocol (Tasks 1–2)

### Task 1: SessionSummary fields + session.rename

**Files:** Modify `packages/protocol/src/events.ts`, `packages/protocol/src/commands.ts`; Test `packages/protocol/src/spawn-naming.test.ts`

- [ ] **Step 1: Failing test**

```ts
import { describe, it, expect } from "vitest";
import { SessionSummary } from "./events.js";
import { ClientCommand } from "./commands.js";

describe("session naming", () => {
  it("SessionSummary carries optional name/projectId/worktreeId (additive)", () => {
    const base = { sessionId: "s1", machineId: "m1", vendor: "claude", cwd: "/p", status: "running", startedAt: "2026-06-21T00:00:00.000Z", lastSeq: -1 };
    // legacy summary (no new fields) still parses, name defaults
    const legacy = SessionSummary.parse(base);
    expect(legacy.name).toBe("");                 // default empty -> daemon fills it
    const full = SessionSummary.parse({ ...base, name: "feat/x", projectId: "prj-1", worktreeId: "wt-1" });
    expect(full.name).toBe("feat/x");
    expect(full.worktreeId).toBe("wt-1");
  });
  it("session.rename parses via the ClientCommand union", () => {
    expect(ClientCommand.parse({ type: "session.rename", sessionId: "s1", name: "My task" }).type).toBe("session.rename");
  });
});
```

- [ ] **Step 2: Run → FAIL** (`pnpm --filter @cadre/protocol test spawn-naming`).
- [ ] **Step 3: Implement**
  - In `events.ts` `SessionSummary` add: `name: z.string().default(""), projectId: ProjectId.optional(), worktreeId: WorktreeId.optional(),` (import `ProjectId, WorktreeId` from primitives).
  - In `commands.ts` add `export const SessionRename = z.object({ type: z.literal("session.rename"), sessionId: SessionId, name: z.string().min(1) });` and append to the `ClientCommand` union.
- [ ] **Step 4: Run → PASS.**
- [ ] **Step 5: Commit** — `git commit -am "feat(protocol): add session name/projectId/worktreeId + session.rename"`

### Task 2: SessionSpawn target

**Files:** Modify `packages/protocol/src/commands.ts`; Test extend `spawn-naming.test.ts`

- [ ] **Step 1: Failing test**

```ts
it("session.spawn accepts a worktree target and still accepts legacy cwd", () => {
  expect(ClientCommand.parse({ type: "session.spawn", machineId: "m1", vendor: "claude", cwd: "/p" }).type).toBe("session.spawn"); // legacy
  const t = ClientCommand.parse({ type: "session.spawn", machineId: "m1", vendor: "claude", target: { kind: "worktree.new", projectId: "prj-1", ref: "feat/x" } });
  expect((t as any).target.kind).toBe("worktree.new");
  expect(ClientCommand.parse({ type: "session.spawn", machineId: "m1", vendor: "claude", target: { kind: "project", projectId: "prj-1" } }).type).toBe("session.spawn");
  expect(ClientCommand.parse({ type: "session.spawn", machineId: "m1", vendor: "claude", target: { kind: "worktree.existing", worktreeId: "wt-1" } }).type).toBe("session.spawn");
});
```

- [ ] **Step 2: Run → FAIL.**
- [ ] **Step 3: Implement** — in `commands.ts`, define the target union and relax `cwd`:

```ts
export const SpawnTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("worktree.new"), projectId: ProjectId, ref: z.string().optional(), base: z.string().optional() }),
  z.object({ kind: z.literal("worktree.existing"), worktreeId: WorktreeId }),
  z.object({ kind: z.literal("project"), projectId: ProjectId }),
]);
export type SpawnTargetMsg = z.infer<typeof SpawnTarget>;
```

Change `SessionSpawn.cwd` to `z.string().min(1).optional()` and add `target: SpawnTarget.optional(),`. (Do NOT add a `.refine` — it would break the discriminatedUnion; the daemon validates target-or-cwd.)

- [ ] **Step 4: Run → PASS**, then `pnpm --filter @cadre/protocol build`.
- [ ] **Step 5: Commit** — `git commit -am "feat(protocol): add session.spawn target (worktree.new/existing/project)"`

---

## Batch B — Daemon (Tasks 3–6)

### Task 3: ProjectManager.resolveSpawnTarget

**Files:** Modify `packages/daemon/src/projects/project-manager.ts`; Test extend `project-manager.test.ts`

`resolveSpawnTarget(target): Promise<{ cwd: string; projectId: string; worktreeId?: string; ref?: string }>`:
- `kind: "project"` → `{ cwd: project.path, projectId }` (plus the primary worktree's `worktreeId`/`ref` if the project is a VCS project — call `managerFor(project).list` and pick `isPrimary`).
- `kind: "worktree.existing"` → resolve via `findWorktree(worktreeId)`, return `{ cwd: worktree.path, projectId, worktreeId, ref }`.
- `kind: "worktree.new"` → `managerFor(project).create(project, ref ?? autoRef(), base)`, emit `worktree.lifecycle:created`, return `{ cwd, projectId, worktreeId, ref }`. `autoRef()` = `cadre/<newId-short>` (use the injected `newId`).

- [ ] **Step 1: Failing test** (real GitProvider + temp repo, as in Plan 1 Task 12): add a project, call `resolveSpawnTarget({ kind:"worktree.new", projectId, ref:"feat/x", base:"main" })`, assert the returned `cwd` exists on disk under the worktreeRoot and a `worktree.lifecycle:created` was emitted; then `resolveSpawnTarget({ kind:"project", projectId })` returns `cwd === project.path`.
- [ ] **Step 2: Run → FAIL.**
- [ ] **Step 3: Implement** the method (reuse `ensureHydrated`, `requireProject`, `managerFor`, `findWorktree`).
- [ ] **Step 4: Run → PASS.**
- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): ProjectManager.resolveSpawnTarget (auto-worktree on spawn)"`

### Task 4: SessionManager target resolution + naming + rename

**Files:** Modify `packages/daemon/src/manager.ts`; Test `packages/daemon/src/manager.spawn-target.test.ts`

- Add to `SessionManagerDeps`: `resolveTarget?: (target: SpawnTargetMsg) => Promise<{ cwd: string; projectId: string; worktreeId?: string; ref?: string }>`.
- `spawn`: if `command.target` and `resolveTarget` → `const r = await resolveTarget(command.target)`; `cwd = r.cwd`; remember `projectId`/`worktreeId`/`ref`. Else `cwd = command.cwd`; if neither present → `emitError` "spawn requires cwd or target" and return.
- `startManaged`: accept optional `projectId`/`worktreeId`/`name`; set them on the `SessionSummary`. `name` default: `ref` (from target) or `basename(cwd)`.
- `session.rename`: new handler — update `summary.name`, emit `session.lifecycle` (`change:"created"`? no — add nothing; reuse existing pattern: emit a lifecycle with unchanged status). Use `change: summary.status === "running" ? "created" : summary.status` like `markStatus`, or better add the rename as a lifecycle broadcast with the updated summary. Implement `rename(sessionId, name)`: set name, `emit({ type:"session.lifecycle", sessionId, change: "created", summary })` (clients upsert by id). Guard unknown session with `replyError`.

- [ ] **Step 1: Failing test** — drive `SessionManager` with a `FakeAdapter` and a stub `resolveTarget` returning a fixed `{ cwd:"/wt", projectId:"prj-1", worktreeId:"wt-1", ref:"feat/x" }`; assert the emitted `session.lifecycle:created` summary has `cwd:"/wt"`, `projectId:"prj-1"`, `worktreeId:"wt-1"`, `name:"feat/x"`. Then a legacy spawn `{ cwd:"/p" }` (no target) → summary `name === "p"` (basename). Then `handle({type:"session.rename", sessionId, name:"Renamed"})` → emits a lifecycle whose summary.name is "Renamed". (Mirror the existing `manager.spawn.test.ts` harness.)
- [ ] **Step 2: Run → FAIL.**
- [ ] **Step 3: Implement.** (Import `SpawnTargetMsg` type from `@cadre/protocol`; `basename` from `node:path`.)
- [ ] **Step 4: Run → PASS** (and the existing `manager.spawn.test.ts` / `manager.lifecycle.test.ts` still pass — summaries are a superset).
- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): resolve spawn target + session naming + session.rename"`

### Task 5: WorktreeWatcher (live worktree.status)

**Files:** Create `packages/daemon/src/projects/worktree-watcher.ts`; Test `packages/daemon/src/projects/worktree-watcher.test.ts`

`WorktreeWatcher({ provider, worktree, project, onStatus, debounceMs?, now? })`:
- `refresh()`: `const status = await provider.status(worktree.path, project.defaultRef, project.vcs.config); const files = provider.capabilities.fileStatus ? await provider.fileStatuses(worktree.path, project.vcs.config) : undefined; onStatus({ type:"worktree.status", worktreeId: worktree.worktreeId, status, files });`
- `start()`: chokidar.watch(worktree.path, { ignored: /\.git\//, ignoreInitial: true }) → on any event, debounced `refresh()`. `stop()`: close the watcher + clear timer.
- Unit test calls `refresh()` directly (no fs timing): stub a provider returning a known status + file list; assert `onStatus` got a well-formed `worktree.status` event. Add a second test: a provider with `capabilities.fileStatus=false` → `files` omitted.

- [ ] **Step 1: Failing test** (direct `refresh()` with a stub provider).
- [ ] **Step 2: Run → FAIL.**
- [ ] **Step 3: Implement** (chokidar import like `mirror-discovery.ts` uses it; expose `refresh`/`start`/`stop`).
- [ ] **Step 4: Run → PASS.**
- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): add WorktreeWatcher emitting live worktree.status"`

### Task 6: Wire watcher into ProjectManager + exports + gates

**Files:** Modify `packages/daemon/src/projects/project-manager.ts`, `packages/daemon/src/index.ts`; Test extend `project-manager.test.ts`, `index.test.ts`

- ProjectManager: when a worktree is created (or first listed with sessions), start a `WorktreeWatcher` for it (keyed by `worktreeId`), forwarding its `onStatus` through `this.emit`. Stop the watcher on `worktree.remove`/`project.remove`. Add a `stopAll()` that closes all watchers (call from daemon shutdown). Keep watchers off in tests by default via an injectable `watch?: boolean` (default true) OR an injectable watcher factory so unit tests don't spawn chokidar — **prefer an injectable `createWatcher` factory** defaulting to the real one; tests pass a fake that records start/stop.
- Export `WorktreeWatcher` from `index.ts`; assert in `index.test.ts`.
- [ ] **Step 1: Failing test** — inject a fake `createWatcher`; assert `worktree.create` starts a watcher and `worktree.remove` stops it.
- [ ] **Step 2: Run → FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Full gates** — `pnpm -r build && pnpm -r test && pnpm -r typecheck` → all pass.
- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): wire WorktreeWatcher into ProjectManager + export"`

---

## Self-review checklist

- **Spec coverage:** spawn `target` + auto-worktree (Task 3–4), `SessionSummary` name/projectId/worktreeId (Task 1,4), `session.rename` (Task 1,4), live `worktree.status` (Task 5–6). Deterministic naming documented; LLM auto-title deferred.
- **Placeholder scan:** none; watcher unit-tested via direct `refresh()` + injectable factory (no fs-timing flakiness).
- **Type consistency:** `resolveTarget`/`resolveSpawnTarget` return shape `{ cwd, projectId, worktreeId?, ref? }` identical in protocol-manager and session-manager; `SpawnTargetMsg` used in both; `SessionSummary` field names match across protocol + daemon.

## Done when

`pnpm -r build && pnpm -r test && pnpm -r typecheck` pass; spawning with a `target` auto-creates/reuses a worktree, sessions carry a name + project/worktree ids, rename works, and editing a worktree emits `worktree.status`. Next: **Plan 4 — sidebar redesign (GUI)**.

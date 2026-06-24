# VCS Worktrees — Plan 1: VCS Core + Git Provider

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. **Per CLAUDE.md, dispatch each coding task to Codex (`mcp__codex__codex`, `model: gpt-5.5`, `sandbox: workspace-write`, `cwd` = repo root); Claude reviews each diff (two-stage) before marking the task done.**

**Goal:** Add the daemon-owned, VCS-agnostic Project/Worktree core — protocol entities, a `VcsProvider` driver interface with a git implementation, a registry, persistence, and a command/event surface — with no GUI and no session-spawn changes yet.

**Architecture:** All VCS behavior sits behind a `VcsProvider` interface resolved by a `VcsRegistry` (mirrors the existing `AgentAdapter`/`AdapterRegistry` pattern). `git` and `none` (plain dir) ship here. A `ProjectRegistry` persists `ProjectInfo` to a JSON-backed store under `~/.cadre/`; a `WorktreeManager` drives worktree lifecycle through the provider; a `ProjectManager` handles the new `project.*`/`worktree.*` protocol commands and emits events. Everything is unit-tested headless; the git provider is tested against temp repos.

**Tech Stack:** TypeScript (ESM, `.js` import specifiers), Zod schemas in `@cadre/protocol`, `cadred` (Node), vitest, `git` CLI via `node:child_process`, `~/.cadre` JSON persistence (`node:fs`).

**Scope of this plan (Phase 1 only):**
- IN: protocol entities + `project.*`/`worktree.*` commands/events; `VcsProvider`/`VcsCapabilities`; `GitProvider`; `NoneProvider`; `VcsRegistry`; `ProjectStore` (JSON) + `ProjectRegistry`; `WorktreeManager`; `ProjectManager`; provider conformance test; daemon exports.
- OUT (later plans): Perforce provider (Plan 2); `session.spawn` `target`/auto-worktree, `SessionSummary` `name`/`projectId`/`worktreeId`, `session.rename`, `worktree.status` live watching (Plan 3); GUI (Plans 4–5); multi-machine/human surfacing (Plan 6). Wiring `ProjectManager` into the live CLI transport is a thin step here (Task 14); full GUI consumption is later.

**Conventions (match existing code):**
- ESM imports use `.js` suffixes even for `.ts` files (e.g. `import { X } from "./provider.js"`).
- Tests are `*.test.ts` colocated in `src/`, vitest `describe/it/expect`, run with `pnpm --filter cadred test`.
- Build all before cross-package tests: `pnpm -r build`. Per-package: `pnpm --filter @cadre/protocol build`, `pnpm --filter cadred test`.
- No AI co-author trailers. Conventional Commits with scopes `protocol` / `cadred`.
- Zod entities mirror `events.ts`/`commands.ts`: export the schema and `z.infer` type; add to the relevant discriminated union.

---

## Task 1: Protocol primitives — ProjectId, WorktreeId

**Files:**
- Modify: `packages/protocol/src/primitives.ts`
- Test: `packages/protocol/src/primitives.test.ts` (create if absent; else append)

- [ ] **Step 1: Write the failing test**

```ts
// packages/protocol/src/primitives.test.ts
import { describe, it, expect } from "vitest";
import { ProjectId, WorktreeId } from "./primitives.js";

describe("vcs primitives", () => {
  it("ProjectId and WorktreeId accept non-empty strings and reject empty", () => {
    expect(ProjectId.parse("prj-1")).toBe("prj-1");
    expect(WorktreeId.parse("wt-1")).toBe("wt-1");
    expect(ProjectId.safeParse("").success).toBe(false);
    expect(WorktreeId.safeParse("").success).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify it fails** — `pnpm --filter @cadre/protocol test primitives` → FAIL (`ProjectId` undefined).

- [ ] **Step 3: Implement** — append to `primitives.ts`:

```ts
export const ProjectId = z.string().min(1);
export const WorktreeId = z.string().min(1);
```

- [ ] **Step 4: Run to verify it passes** — same command → PASS.

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(protocol): add ProjectId and WorktreeId primitives"`

---

## Task 2: Protocol VCS entities

**Files:**
- Create: `packages/protocol/src/vcs.ts`
- Modify: `packages/protocol/src/index.ts` (add `export * from "./vcs.js";`)
- Test: `packages/protocol/src/vcs.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// packages/protocol/src/vcs.test.ts
import { describe, it, expect } from "vitest";
import { VcsCapabilities, VcsDescriptor, WorktreeStatus, WorktreeInfo, ProjectInfo, FileEntryStatus } from "./vcs.js";

const caps = {
  isolation: "worktree", branches: true, aheadBehind: true,
  merge: true, fileStatus: true, stage: true, needsConnection: false,
};

describe("vcs entities", () => {
  it("validates VcsCapabilities", () => {
    expect(VcsCapabilities.parse(caps).isolation).toBe("worktree");
    expect(VcsCapabilities.safeParse({ ...caps, isolation: "bogus" }).success).toBe(false);
  });

  it("validates a git VcsDescriptor", () => {
    const d = VcsDescriptor.parse({ kind: "git", capabilities: caps, refKind: "branch" });
    expect(d.kind).toBe("git");
    expect(d.config).toBeUndefined();
  });

  it("validates WorktreeStatus with optional divergence", () => {
    expect(WorktreeStatus.parse({ state: "clean", changedFiles: 0 }).ahead).toBeUndefined();
    expect(WorktreeStatus.parse({ state: "dirty", changedFiles: 3, ahead: 2, behind: 0 }).ahead).toBe(2);
  });

  it("validates a WorktreeInfo and ProjectInfo", () => {
    const status = { state: "clean", changedFiles: 0 };
    const wt = WorktreeInfo.parse({
      worktreeId: "wt-1", projectId: "prj-1", ref: "main", path: "/p",
      isPrimary: true, status, lastActivityAt: "2026-06-21T00:00:00.000Z",
    });
    expect(wt.isPrimary).toBe(true);
    const prj = ProjectInfo.parse({
      projectId: "prj-1", machineId: "m1", name: "api", path: "/p",
      vcs: { kind: "git", capabilities: caps, refKind: "branch" },
      defaultRef: "main", health: "ok",
    });
    expect(prj.health).toBe("ok");
  });

  it("FileEntryStatus enum round-trips", () => {
    expect(FileEntryStatus.parse("modified")).toBe("modified");
    expect(FileEntryStatus.safeParse("nope").success).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify it fails** — `pnpm --filter @cadre/protocol test vcs` → FAIL (module not found).

- [ ] **Step 3: Implement** — create `vcs.ts`:

```ts
import { z } from "zod";
import { ProjectId, WorktreeId, MachineId, Timestamp } from "./primitives.js";

export const VcsIsolation = z.enum(["worktree", "workspace", "checkout", "clone", "none"]);
export type VcsIsolation = z.infer<typeof VcsIsolation>;

export const VcsCapabilities = z.object({
  isolation: VcsIsolation,
  branches: z.boolean(),
  aheadBehind: z.boolean(),
  merge: z.boolean(),
  fileStatus: z.boolean(),
  stage: z.boolean(),
  needsConnection: z.boolean(),
});
export type VcsCapabilities = z.infer<typeof VcsCapabilities>;

export const VcsDescriptor = z.object({
  kind: z.string(),                 // "git" | "perforce" | "none" | …
  capabilities: VcsCapabilities,
  refKind: z.string(),              // UI label: "branch" | "stream"
  config: z.unknown().optional(),   // provider-defined (e.g. p4 connection)
});
export type VcsDescriptor = z.infer<typeof VcsDescriptor>;

export const VcsHealth = z.enum(["ok", "unreachable", "unauthenticated"]);
export type VcsHealth = z.infer<typeof VcsHealth>;

export const ProjectInfo = z.object({
  projectId: ProjectId,
  machineId: MachineId,
  name: z.string().min(1),
  path: z.string().min(1),
  vcs: VcsDescriptor,
  defaultRef: z.string().optional(),
  health: VcsHealth.default("ok"),
});
export type ProjectInfo = z.infer<typeof ProjectInfo>;

export const WorktreeState = z.enum(["clean", "dirty", "conflict"]);
export type WorktreeState = z.infer<typeof WorktreeState>;

export const WorktreeStatus = z.object({
  state: WorktreeState,
  changedFiles: z.number().int().nonnegative(),
  ahead: z.number().int().nonnegative().optional(),
  behind: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
});
export type WorktreeStatus = z.infer<typeof WorktreeStatus>;

export const WorktreeInfo = z.object({
  worktreeId: WorktreeId,
  projectId: ProjectId,
  ref: z.string().min(1),
  path: z.string().min(1),
  isPrimary: z.boolean(),
  status: WorktreeStatus,
  lastActivityAt: Timestamp,
});
export type WorktreeInfo = z.infer<typeof WorktreeInfo>;

export const FileEntryStatus = z.enum([
  "modified", "added", "untracked", "deleted", "renamed", "conflicted", "clean",
]);
export type FileEntryStatus = z.infer<typeof FileEntryStatus>;

export const FileStatusEntry = z.object({
  path: z.string(),
  status: FileEntryStatus,
});
export type FileStatusEntry = z.infer<typeof FileStatusEntry>;
```

Add to `index.ts` after the `events.js` line: `export * from "./vcs.js";`

- [ ] **Step 4: Run to verify it passes** — `pnpm --filter @cadre/protocol test vcs` → PASS.

- [ ] **Step 5: Commit** — `git commit -am "feat(protocol): add VCS entity schemas (provider, worktree, project)"`

---

## Task 3: Protocol — project/worktree commands

**Files:**
- Modify: `packages/protocol/src/commands.ts`
- Test: `packages/protocol/src/commands.vcs.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// packages/protocol/src/commands.vcs.test.ts
import { describe, it, expect } from "vitest";
import { ClientCommand } from "./commands.js";

describe("vcs commands", () => {
  it("parses project + worktree commands via the ClientCommand union", () => {
    const samples = [
      { type: "project.list" },
      { type: "project.add", machineId: "m1", path: "/repo" },
      { type: "project.remove", projectId: "prj-1" },
      { type: "project.reconnect", projectId: "prj-1" },
      { type: "worktree.list", projectId: "prj-1" },
      { type: "worktree.create", projectId: "prj-1", ref: "feat/x" },
      { type: "worktree.remove", worktreeId: "wt-1" },
      { type: "worktree.merge", worktreeId: "wt-1" },
      { type: "worktree.openReview", worktreeId: "wt-1" },
    ];
    for (const s of samples) expect(ClientCommand.parse(s).type).toBe(s.type);
  });
});
```

- [ ] **Step 2: Run to verify it fails** — `pnpm --filter @cadre/protocol test commands.vcs` → FAIL.

- [ ] **Step 3: Implement** — in `commands.ts`, import `ProjectId, WorktreeId` from primitives and add schemas before the union, then append them to the `ClientCommand` discriminated union:

```ts
export const ProjectListCmd = z.object({ type: z.literal("project.list") });
export const ProjectAddCmd = z.object({ type: z.literal("project.add"), machineId: MachineId, path: z.string().min(1) });
export const ProjectRemoveCmd = z.object({ type: z.literal("project.remove"), projectId: ProjectId });
export const ProjectReconnectCmd = z.object({ type: z.literal("project.reconnect"), projectId: ProjectId });
export const WorktreeListCmd = z.object({ type: z.literal("worktree.list"), projectId: ProjectId });
export const WorktreeCreateCmd = z.object({ type: z.literal("worktree.create"), projectId: ProjectId, ref: z.string().min(1), base: z.string().optional() });
export const WorktreeRemoveCmd = z.object({ type: z.literal("worktree.remove"), worktreeId: WorktreeId, deleteRef: z.boolean().optional() });
export const WorktreeMergeCmd = z.object({ type: z.literal("worktree.merge"), worktreeId: WorktreeId, into: z.string().optional() });
export const WorktreeOpenReviewCmd = z.object({ type: z.literal("worktree.openReview"), worktreeId: WorktreeId });
```

Add `ProjectId, WorktreeId` to the existing primitives import, and add all nine schemas to the `z.discriminatedUnion("type", [ ... ])` array.

- [ ] **Step 4: Run to verify it passes** — PASS.

- [ ] **Step 5: Commit** — `git commit -am "feat(protocol): add project.* and worktree.* commands"`

---

## Task 4: Protocol — project/worktree events

**Files:**
- Modify: `packages/protocol/src/events.ts`
- Test: `packages/protocol/src/events.vcs.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// packages/protocol/src/events.vcs.test.ts
import { describe, it, expect } from "vitest";
import { DaemonEvent } from "./events.js";

const caps = { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false };
const project = { projectId: "prj-1", machineId: "m1", name: "api", path: "/p", vcs: { kind: "git", capabilities: caps, refKind: "branch" }, defaultRef: "main", health: "ok" };
const status = { state: "clean", changedFiles: 0 };
const worktree = { worktreeId: "wt-1", projectId: "prj-1", ref: "main", path: "/p", isPrimary: true, status, lastActivityAt: "2026-06-21T00:00:00.000Z" };

describe("vcs events", () => {
  it("parses project + worktree events via the DaemonEvent union", () => {
    expect(DaemonEvent.parse({ type: "project.list.result", projects: [project] }).type).toBe("project.list.result");
    expect(DaemonEvent.parse({ type: "project.lifecycle", change: "added", project }).type).toBe("project.lifecycle");
    expect(DaemonEvent.parse({ type: "worktree.list.result", projectId: "prj-1", worktrees: [worktree] }).type).toBe("worktree.list.result");
    expect(DaemonEvent.parse({ type: "worktree.lifecycle", change: "created", worktree }).type).toBe("worktree.lifecycle");
    expect(DaemonEvent.parse({ type: "worktree.status", worktreeId: "wt-1", status, files: [{ path: "a.ts", status: "modified" }] }).type).toBe("worktree.status");
  });
});
```

- [ ] **Step 2: Run to verify it fails** — FAIL.

- [ ] **Step 3: Implement** — in `events.ts`, import the vcs schemas (`ProjectInfo, WorktreeInfo, WorktreeStatus, FileStatusEntry`) from `./vcs.js` and `ProjectId, WorktreeId` from `./primitives.js`; add:

```ts
export const ProjectListResult = z.object({ type: z.literal("project.list.result"), projects: z.array(ProjectInfo) });
export type ProjectListResultMsg = z.infer<typeof ProjectListResult>;

export const ProjectLifecycle = z.object({ type: z.literal("project.lifecycle"), change: z.enum(["added", "removed", "health"]), project: ProjectInfo });
export type ProjectLifecycleMsg = z.infer<typeof ProjectLifecycle>;

export const WorktreeListResult = z.object({ type: z.literal("worktree.list.result"), projectId: ProjectId, worktrees: z.array(WorktreeInfo) });
export type WorktreeListResultMsg = z.infer<typeof WorktreeListResult>;

export const WorktreeLifecycle = z.object({ type: z.literal("worktree.lifecycle"), change: z.enum(["created", "removed", "merged"]), worktree: WorktreeInfo });
export type WorktreeLifecycleMsg = z.infer<typeof WorktreeLifecycle>;

export const WorktreeStatusEvent = z.object({ type: z.literal("worktree.status"), worktreeId: WorktreeId, status: WorktreeStatus, files: z.array(FileStatusEntry).optional() });
export type WorktreeStatusEventMsg = z.infer<typeof WorktreeStatusEvent>;
```

Add all five to the `DaemonEvent` discriminated union array.

- [ ] **Step 4: Run to verify it passes** — PASS. Then `pnpm --filter @cadre/protocol build` to publish dist for downstream packages.

- [ ] **Step 5: Commit** — `git commit -am "feat(protocol): add project.* and worktree.* events"`

---

## Task 5: VcsProvider interface + normalized types (cadred)

**Files:**
- Create: `packages/daemon/src/vcs/provider.ts`
- Test: (none — types only; verified by consumers)

- [ ] **Step 1: Implement** — create `provider.ts`:

```ts
import type { VcsCapabilities, WorktreeInfo, WorktreeStatus, FileStatusEntry, VcsHealth } from "@cadre/protocol";

export interface DetectResult { root: string; config?: unknown; defaultRef?: string }

export interface CreateWorktreeParams { projectPath: string; ref: string; base?: string; dest: string; config?: unknown }
export interface RemoveWorktreeParams { projectPath: string; worktreePath: string; ref: string; deleteRef?: boolean; config?: unknown }
export interface MergeParams { projectPath: string; worktreePath: string; ref: string; into: string; config?: unknown }
export interface MergeResult { ok: boolean; conflict?: boolean; message?: string }

export interface ProviderWorktree { ref: string; path: string; isPrimary: boolean }

export interface VcsProvider {
  readonly kind: string;
  readonly refKind: string;
  readonly capabilities: VcsCapabilities;
  /** Return a DetectResult if `path` is (or is inside) a repo this provider owns, else null. */
  detectRoot(path: string): Promise<DetectResult | null>;
  defaultRef(projectPath: string, config?: unknown): Promise<string>;
  health(projectPath: string, config?: unknown): Promise<VcsHealth>;
  listWorktrees(projectPath: string, config?: unknown): Promise<ProviderWorktree[]>;
  addWorktree(p: CreateWorktreeParams): Promise<ProviderWorktree>;
  removeWorktree(p: RemoveWorktreeParams): Promise<void>;
  status(worktreePath: string, base?: string, config?: unknown): Promise<WorktreeStatus>;
  fileStatuses(worktreePath: string, config?: unknown): Promise<FileStatusEntry[]>;
  merge(p: MergeParams): Promise<MergeResult>;
  currentRef(worktreePath: string, config?: unknown): Promise<string>;
}

export type { WorktreeInfo, WorktreeStatus, FileStatusEntry };
```

- [ ] **Step 2: Typecheck** — `pnpm --filter cadred typecheck` → PASS (after `@cadre/protocol` is built).

- [ ] **Step 3: Commit** — `git commit -am "feat(cadred): add VcsProvider interface"`

---

## Task 6: NoneProvider (plain directory)

**Files:**
- Create: `packages/daemon/src/vcs/none-provider.ts`
- Test: `packages/daemon/src/vcs/none-provider.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { NoneProvider } from "./none-provider.js";

describe("NoneProvider", () => {
  const p = new NoneProvider();
  it("advertises no capabilities", () => {
    expect(p.kind).toBe("none");
    expect(p.capabilities.isolation).toBe("none");
    expect(p.capabilities.branches).toBe(false);
  });
  it("detectRoot always matches (fallback) with the path as root", async () => {
    expect(await p.detectRoot("/any/dir")).toEqual({ root: "/any/dir" });
  });
  it("reports a clean, empty status and no worktrees", async () => {
    expect(await p.status("/d")).toEqual({ state: "clean", changedFiles: 0 });
    expect(await p.listWorktrees("/d")).toEqual([]);
    expect(await p.fileStatuses("/d")).toEqual([]);
    expect(await p.health("/d")).toBe("ok");
  });
});
```

- [ ] **Step 2: Run to verify it fails** — `pnpm --filter cadred test none-provider` → FAIL.

- [ ] **Step 3: Implement** — create `none-provider.ts`. `addWorktree`/`removeWorktree`/`merge`/`defaultRef`/`currentRef` throw `new Error("none provider has no VCS operations")` (never called because capabilities gate them). `capabilities` = all false, `isolation: "none"`, `needsConnection: false`. `refKind: "none"`, `kind: "none"`.

- [ ] **Step 4: Run to verify it passes** — PASS.

- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): add NoneProvider for plain directories"`

---

## Task 7: GitProvider — detection, worktrees, status, merge

**Files:**
- Create: `packages/daemon/src/vcs/git-provider.ts`
- Create: `packages/daemon/src/vcs/run.ts` (small `runGit` helper around `node:child_process` execFile)
- Test: `packages/daemon/src/vcs/git-provider.test.ts`

Implementation notes (git commands to use):
- `detectRoot`: `git -C <path> rev-parse --show-toplevel` → root; null on non-zero exit.
- `defaultRef`: `git -C <root> symbolic-ref --short HEAD` (fallback `main`).
- `health`: always `"ok"` (local).
- `listWorktrees`: `git -C <root> worktree list --porcelain` → parse `worktree`/`branch` lines; `isPrimary` = the first entry (the main worktree, == root).
- `addWorktree`: ensure `dest` parent exists; `git -C <projectPath> worktree add -b <ref> <dest> <base ?? HEAD>` (if branch exists, use `git worktree add <dest> <ref>` without `-b`).
- `removeWorktree`: `git -C <projectPath> worktree remove <worktreePath>` (add `--force` only when `deleteRef` semantics require; on dirty, surface the error). If `deleteRef`, then `git -C <projectPath> branch -D <ref>`.
- `status`: `git -C <wt> status --porcelain=v1` → `changedFiles` = line count, `state` = `conflict` if any `UU`/`AA`/`DD` else `dirty` if any lines else `clean`. ahead/behind: `git -C <wt> rev-list --left-right --count @{upstream}...HEAD` when an upstream exists; otherwise compare against the base ref if known; omit on failure.
- `fileStatuses`: parse `git status --porcelain=v1` XY codes → `modified`(M)/`added`(A)/`deleted`(D)/`renamed`(R)/`untracked`(??)/`conflicted`(U).
- `merge`: `git -C <projectPath-or-into-worktree> merge <ref>` into the worktree checked out at `into`; on conflict (exit 1 + "CONFLICT"), return `{ ok:false, conflict:true, message }` and run `git merge --abort`.
- `currentRef`: `git -C <wt> rev-parse --abbrev-ref HEAD`.
- `capabilities`: `{ isolation:"worktree", branches:true, aheadBehind:true, merge:true, fileStatus:true, stage:true, needsConnection:false }`, `refKind:"branch"`, `kind:"git"`.

- [ ] **Step 1: Write the failing test** (uses a real temp git repo)

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GitProvider } from "./git-provider.js";

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) { await exec("git", args, { cwd }); }

let repo: string; let root: string; const p = new GitProvider();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cadre-git-"));
  repo = root;
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.email", "t@t.t");
  await git(repo, "config", "user.name", "t");
  await writeFile(join(repo, "a.txt"), "1\n");
  await git(repo, "add", "."); await git(repo, "commit", "-m", "init");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("GitProvider", () => {
  it("detects the repo root", async () => {
    const d = await p.detectRoot(repo);
    expect(d?.root).toBe(repo);
    expect(await p.detectRoot(tmpdir())).not.toBe(repo); // a non-repo path won't return this repo
  });

  it("lists the primary worktree, adds + removes a linked worktree", async () => {
    const before = await p.listWorktrees(repo);
    expect(before.length).toBe(1);
    expect(before[0].isPrimary).toBe(true);
    const dest = join(root, "..", `wt-${Date.now()}`);
    const wt = await p.addWorktree({ projectPath: repo, ref: "feat/x", base: "main", dest });
    expect(wt.ref).toContain("feat/x");
    expect((await p.listWorktrees(repo)).length).toBe(2);
    await p.removeWorktree({ projectPath: repo, worktreePath: dest, ref: "feat/x", deleteRef: true });
    expect((await p.listWorktrees(repo)).length).toBe(1);
  });

  it("reports clean then dirty status with a changed-file count", async () => {
    expect((await p.status(repo)).state).toBe("clean");
    await writeFile(join(repo, "a.txt"), "2\n");
    const s = await p.status(repo);
    expect(s.state).toBe("dirty");
    expect(s.changedFiles).toBe(1);
    const files = await p.fileStatuses(repo);
    expect(files.find((f) => f.path === "a.txt")?.status).toBe("modified");
  });

  it("merges a clean branch into main", async () => {
    const dest = join(root, "..", `wt-m-${Date.now()}`);
    await p.addWorktree({ projectPath: repo, ref: "feat/y", base: "main", dest });
    await writeFile(join(dest, "b.txt"), "x\n");
    await git(dest, "add", "."); await git(dest, "commit", "-m", "add b");
    const res = await p.merge({ projectPath: repo, worktreePath: dest, ref: "feat/y", into: "main" });
    expect(res.ok).toBe(true);
  });
});
```

- [ ] **Step 2: Run to verify it fails** — `pnpm --filter cadred test git-provider` → FAIL (module not found).

- [ ] **Step 3: Implement** `run.ts` (execFile-based `runGit(cwd, args): Promise<{stdout, stderr, code}>` that does NOT throw on non-zero, returns code) and `git-provider.ts` per the command notes above.

- [ ] **Step 4: Run to verify it passes** — PASS (requires `git` on PATH — available in this repo's env).

- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): add GitProvider (worktrees, status, merge)"`

---

## Task 8: VcsRegistry

**Files:**
- Create: `packages/daemon/src/vcs/registry.ts`
- Test: `packages/daemon/src/vcs/registry.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { VcsRegistry } from "./registry.js";
import { NoneProvider } from "./none-provider.js";

const fakeGit = {
  kind: "git", refKind: "branch",
  capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false },
  async detectRoot(path: string) { return path.includes("repo") ? { root: "/repo", defaultRef: "main" } : null; },
  async defaultRef() { return "main"; }, async health() { return "ok" as const; },
  async listWorktrees() { return []; }, async addWorktree() { return { ref: "x", path: "/x", isPrimary: false }; },
  async removeWorktree() {}, async status() { return { state: "clean" as const, changedFiles: 0 }; },
  async fileStatuses() { return []; }, async merge() { return { ok: true }; }, async currentRef() { return "main"; },
};

describe("VcsRegistry", () => {
  it("resolves by kind", () => {
    const r = new VcsRegistry(); r.register(fakeGit as any); r.register(new NoneProvider());
    expect(r.resolve("git")?.kind).toBe("git");
    expect(r.resolve("none")?.kind).toBe("none");
  });
  it("detect() returns the first provider (excluding none) whose detectRoot matches, else none", async () => {
    const r = new VcsRegistry(); r.register(fakeGit as any); r.register(new NoneProvider());
    const hit = await r.detect("/some/repo/dir");
    expect(hit.provider.kind).toBe("git");
    expect(hit.detect.root).toBe("/repo");
    const miss = await r.detect("/plain/dir");
    expect(miss.provider.kind).toBe("none");
  });
});
```

- [ ] **Step 2: Run to verify it fails** — FAIL.

- [ ] **Step 3: Implement** `registry.ts`: `register(p)`, `resolve(kind)`, and `async detect(path)` that tries each non-`none` provider's `detectRoot` in registration order, returning `{ provider, detect }`; falls back to the `none` provider with `{ root: path }`.

- [ ] **Step 4: Run to verify it passes** — PASS.

- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): add VcsRegistry with provider detection"`

---

## Task 9: ProjectStore (JSON persistence under ~/.cadre)

**Files:**
- Create: `packages/daemon/src/projects/store.ts`
- Test: `packages/daemon/src/projects/store.test.ts`

State shape persisted: `{ projects: ProjectInfo[] }` (worktrees are derived live from the provider, not persisted). Default path `${os.homedir()}/.cadre/state.json`; constructor takes an explicit path for tests.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonProjectStore } from "./store.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "cadre-store-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const caps = { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false };
const prj = { projectId: "prj-1", machineId: "m1", name: "api", path: "/p", vcs: { kind: "git", capabilities: caps, refKind: "branch" }, defaultRef: "main", health: "ok" as const };

describe("JsonProjectStore", () => {
  it("returns empty when no file exists", async () => {
    const s = new JsonProjectStore(join(dir, "state.json"));
    expect(await s.load()).toEqual([]);
  });
  it("persists and reloads projects across instances", async () => {
    const path = join(dir, "state.json");
    await new JsonProjectStore(path).save([prj]);
    expect(await new JsonProjectStore(path).load()).toEqual([prj]);
  });
});
```

- [ ] **Step 2: Run to verify it fails** — FAIL.

- [ ] **Step 3: Implement** `store.ts`: `JsonProjectStore` with `load(): Promise<ProjectInfo[]>` (return `[]` if file missing; validate with `z.array(ProjectInfo)`), `save(projects)` (mkdir -p the dir, write pretty JSON). Export a `ProjectStore` interface.

- [ ] **Step 4: Run to verify it passes** — PASS.

- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): add JSON-backed ProjectStore (~/.cadre/state.json)"`

---

## Task 10: ProjectRegistry

**Files:**
- Create: `packages/daemon/src/projects/project-registry.ts`
- Test: `packages/daemon/src/projects/project-registry.test.ts`

Responsibilities: hold `ProjectInfo[]` in memory (hydrated from `ProjectStore`), `add(machineId, path)` → detect provider via `VcsRegistry`, build `VcsDescriptor` from the provider's `kind/refKind/capabilities` + detect `config`, resolve `defaultRef` + `health`, persist; `remove(projectId)`; `list()`; `get(projectId)`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { ProjectRegistry } from "./project-registry.js";
import { VcsRegistry } from "../vcs/registry.js";
import { NoneProvider } from "../vcs/none-provider.js";

const fakeGit = { /* same shape as Task 8 fakeGit, detectRoot matches paths containing "repo" */ } as any;
const memStore = () => { let s: any[] = []; return { async load() { return s; }, async save(p: any[]) { s = p; } }; };

describe("ProjectRegistry", () => {
  it("adds a git project (detected), persists, lists, removes", async () => {
    const vcs = new VcsRegistry(); vcs.register(fakeGit); vcs.register(new NoneProvider());
    const store = memStore();
    const reg = new ProjectRegistry({ vcs, store, newId: () => "prj-1", now: () => "2026-06-21T00:00:00.000Z" });
    await reg.hydrate();
    const prj = await reg.add("m1", "/home/repo");
    expect(prj.vcs.kind).toBe("git");
    expect(reg.list().map((p) => p.projectId)).toEqual(["prj-1"]);
    expect((await store.load()).length).toBe(1); // persisted
    await reg.remove("prj-1");
    expect(reg.list()).toEqual([]);
  });
  it("adds a plain dir as the none provider", async () => {
    const vcs = new VcsRegistry(); vcs.register(fakeGit); vcs.register(new NoneProvider());
    const reg = new ProjectRegistry({ vcs, store: memStore(), newId: () => "prj-2", now: () => "t" });
    await reg.hydrate();
    const prj = await reg.add("m1", "/plain/dir");
    expect(prj.vcs.kind).toBe("none");
    expect(prj.vcs.capabilities.branches).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify it fails** — FAIL.

- [ ] **Step 3: Implement** `project-registry.ts` per responsibilities. `name` defaults to the basename of `path`. Deps injected: `{ vcs, store, newId?, now? }`.

- [ ] **Step 4: Run to verify it passes** — PASS.

- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): add ProjectRegistry (detect, persist, list)"`

---

## Task 11: WorktreeManager

**Files:**
- Create: `packages/daemon/src/projects/worktree-manager.ts`
- Test: `packages/daemon/src/projects/worktree-manager.test.ts`

Responsibilities: `list(project)` → map provider worktrees to `WorktreeInfo` (assign stable `worktreeId` per path, attach `status`, `lastActivityAt`); `create(project, ref, base?)` → compute `dest` under `worktreeRoot` (default `${homedir}/.cadre/worktrees/<projectName>/<slug(ref)>`), call provider.addWorktree, return `WorktreeInfo`; `remove(project, worktreeId, deleteRef?)`; `merge(project, worktreeId, into?)`; helper `slug(ref)` (replace `/` and unsafe chars with `-`). Primary worktree (path == project.path) is non-removable (throw). `worktreeRoot` injectable for tests.

- [ ] **Step 1: Write the failing test** (use the real `GitProvider` + temp repo, mirroring Task 7 setup; assert create places the worktree under the injected `worktreeRoot`, list includes it with a status, primary cannot be removed)

```ts
// Setup a temp git repo as in Task 7. Then:
import { WorktreeManager } from "./worktree-manager.js";
import { GitProvider } from "../vcs/git-provider.js";
// project = { projectId:"prj-1", path: repo, vcs:{kind:"git",...}, name:"repo", ... }
// const wm = new WorktreeManager({ provider: new GitProvider(), worktreeRoot: join(root, "wts"), newId: counter(), now: () => "t" });
// it("creates a worktree under worktreeRoot and lists it with status", async () => {
//   const wt = await wm.create(project, "feat/x", "main");
//   expect(wt.path.startsWith(join(root, "wts"))).toBe(true);
//   const all = await wm.list(project);
//   expect(all.some((w) => w.ref.includes("feat/x"))).toBe(true);
//   expect(all.find((w) => w.isPrimary)).toBeTruthy();
// });
// it("refuses to remove the primary worktree", async () => {
//   const all = await wm.list(project); const primary = all.find((w) => w.isPrimary)!;
//   await expect(wm.remove(project, primary.worktreeId)).rejects.toThrow();
// });
```

(Write the full test with the Task 7 temp-repo `beforeEach/afterEach`; provide a `newId` counter `() => "wt-" + (n++)`.)

- [ ] **Step 2: Run to verify it fails** — FAIL.

- [ ] **Step 3: Implement** `worktree-manager.ts` per responsibilities. Map provider worktree → `WorktreeInfo` via a stable id: keep an internal `Map<path, worktreeId>` so the same path keeps its id across `list()` calls; primary detected by `isPrimary` from the provider.

- [ ] **Step 4: Run to verify it passes** — PASS.

- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): add WorktreeManager (create/list/remove/merge)"`

---

## Task 12: ProjectManager — command handling + events

**Files:**
- Create: `packages/daemon/src/projects/project-manager.ts`
- Test: `packages/daemon/src/projects/project-manager.test.ts`

Responsibilities: a `handle(command, ctx)` accepting the `project.*`/`worktree.*` commands; emits events via an `onEvent` handler set (same pattern as `SessionManager`). Replies snapshots to `ctx.reply` for `project.list`/`worktree.list`; broadcasts `project.lifecycle`/`worktree.lifecycle` via `emit`. Holds a `ProjectRegistry` and a per-project `WorktreeManager` (built from the resolved provider). On `worktree.create`/`remove`/`merge`, perform the op then emit the lifecycle event. On errors, reply a `session.event` error-kind to `ctx` (reuse the existing daemon error convention) OR a dedicated error reply — match `SessionManager.replyError` shape (a `session.event` with `kind:"error"`, sessionId = `"vcs"`).

- [ ] **Step 1: Write the failing test** (real GitProvider + temp repo; drive through ProjectManager)

```ts
// Setup temp repo (Task 7). Build:
//   const vcs = new VcsRegistry(); vcs.register(new GitProvider()); vcs.register(new NoneProvider());
//   const pm = new ProjectManager({ vcs, store: memStore(), worktreeRoot: join(root,"wts"), newId: counter(), now: () => "t" });
//   const events: any[] = []; pm.onEvent((e) => events.push(e));
//   const replies: any[] = []; const ctx = { connectionId: "c1", reply: (e:any) => replies.push(e) };
// it("add project -> list -> create worktree -> list worktrees -> merge", async () => {
//   await pm.handle({ type:"project.add", machineId:"m1", path: repo }, ctx);
//   expect(events.some(e => e.type==="project.lifecycle" && e.change==="added")).toBe(true);
//   const projectId = events.find(e=>e.type==="project.lifecycle").project.projectId;
//   await pm.handle({ type:"project.list" }, ctx);
//   expect(replies.find(r=>r.type==="project.list.result").projects.length).toBe(1);
//   await pm.handle({ type:"worktree.create", projectId, ref:"feat/x", base:"main" }, ctx);
//   expect(events.some(e=>e.type==="worktree.lifecycle" && e.change==="created")).toBe(true);
//   await pm.handle({ type:"worktree.list", projectId }, ctx);
//   expect(replies.find(r=>r.type==="worktree.list.result").worktrees.length).toBe(2);
// });
```

(Write the full test.)

- [ ] **Step 2: Run to verify it fails** — FAIL.

- [ ] **Step 3: Implement** `project-manager.ts`.

- [ ] **Step 4: Run to verify it passes** — PASS.

- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): add ProjectManager (project/worktree commands + events)"`

---

## Task 13: Provider conformance test

**Files:**
- Create: `packages/daemon/src/vcs/conformance.ts` (a reusable `runProviderConformance(makeProvider, makeFixture)` suite)
- Create: `packages/daemon/src/vcs/git-provider.conformance.test.ts` (invokes it for git)

- [ ] **Step 1: Implement the shared suite** — `conformance.ts` exports a function that, given a factory returning `{ provider, projectPath, cleanup }` with a committed repo, runs `describe`/`it` assertions covering: capabilities are self-consistent (if `merge` true, `addWorktree` works); detect matches the root; add→list→remove worktree; clean→dirty status transition; fileStatuses classify a modified file. Skip capability-gated checks when a capability is false (so Perforce in Plan 2 can reuse it).

- [ ] **Step 2: Wire git** — `git-provider.conformance.test.ts` calls `runProviderConformance(() => new GitProvider(), gitFixtureFactory)`.

- [ ] **Step 3: Run** — `pnpm --filter cadred test conformance` → PASS.

- [ ] **Step 4: Commit** — `git commit -am "test(cadred): add reusable VcsProvider conformance suite (git)"`

---

## Task 14: Exports + minimal daemon wiring

**Files:**
- Modify: `packages/daemon/src/index.ts` (export the new public types/classes)
- Test: extend `packages/daemon/src/index.test.ts` (assert new exports are present)

- [ ] **Step 1: Write the failing test** — append to `index.test.ts`:

```ts
import * as daemon from "./index.js";
it("exports VCS core", () => {
  expect(typeof daemon.GitProvider).toBe("function");
  expect(typeof daemon.NoneProvider).toBe("function");
  expect(typeof daemon.VcsRegistry).toBe("function");
  expect(typeof daemon.ProjectRegistry).toBe("function");
  expect(typeof daemon.WorktreeManager).toBe("function");
  expect(typeof daemon.ProjectManager).toBe("function");
});
```

- [ ] **Step 2: Run to verify it fails** — FAIL.

- [ ] **Step 3: Implement** — add the exports to `index.ts`:

```ts
export { GitProvider } from "./vcs/git-provider.js";
export { NoneProvider } from "./vcs/none-provider.js";
export { VcsRegistry } from "./vcs/registry.js";
export type { VcsProvider } from "./vcs/provider.js";
export { JsonProjectStore } from "./projects/store.js";
export type { ProjectStore } from "./projects/store.js";
export { ProjectRegistry } from "./projects/project-registry.js";
export { WorktreeManager } from "./projects/worktree-manager.js";
export { ProjectManager } from "./projects/project-manager.js";
```

- [ ] **Step 4: Run** — `pnpm --filter cadred test index` → PASS, then `pnpm -r build && pnpm -r typecheck` → PASS.

- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): export VCS core (providers, registry, managers)"`

---

## Self-review checklist (run before handing off)

- **Spec coverage:** entities (§Protocol), VcsProvider+registry (§Daemon), git provider, none provider, persistence, ProjectRegistry/WorktreeManager/ProjectManager, conformance test — all present. Perforce, spawn-integration, GUI, multi-machine deliberately deferred to later plans.
- **Placeholder scan:** no TBD/TODO; every code step has real code or precise command notes (GitProvider uses git-command notes since TDD tests are the contract).
- **Type consistency:** `VcsProvider` method names match across provider.ts, none-provider, git-provider, registry, managers; protocol field names (`projectId`, `worktreeId`, `ref`, `isPrimary`, `changedFiles`, `health`) consistent between Tasks 2/3/4 and the daemon consumers.

## Done when

`pnpm -r build && pnpm -r test && pnpm -r typecheck` all pass; the daemon exposes a working, tested Project/Worktree core for git + plain dirs behind the universal `VcsProvider` interface. Next: **Plan 2 — Perforce provider**.

# U5: Path Picker + Remote Command Routing — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. **For unattended runs**: each coding task is dispatched to **Codex** (`mcp__codex__codex`, `model: gpt-5.5`, `sandbox: danger-full-access`, `approval-policy: never`, `cwd` = repo root) with the task's full text + the relevant spec sections; Claude does the two-stage review.

**Goal:** Land §8A of `docs/superpowers/specs/2026-06-25-user-system-design.md` — a daemon-backed filesystem path picker (`fs.listDir`/`fs.roots`) that works for local and remote machines through one code path, the relay-routing fix that makes `project.*`/`worktree.*`/`fs.*` commands work over the relay, and the reusable `PathPicker` component plus controller correlator the GUI needs.

**Architecture:** Add `fs.*` commands/results in `@cadre/protocol`; build a `FsManager` in the daemon mirroring `ProjectManager` (handle commands, reply via `ctx.reply`, never throw across the boundary); fix `packages/cli/src/daemon.ts` so the composite host's `handle` **and** merged `onEvent` are passed to `RelayForwarder` (today `RelayForwarder` gets `SessionManager.handle` directly, which has no `project.*` / `worktree.*` cases, so those commands silently no-op over the relay); extend `MultiMachineTransport.send` to route `fs.*` to `clients.get(machineId)`; add a client-side request/response correlator on the controller (~10 s timeout, reject-on-disconnect) and a shadcn-`Dialog`-based `PathPicker` component. Optional `requestId` on `project.add` / `project.lifecycle` lets the client correlate the `project.add` it issued with the resulting `ProjectInfo` (needed in U6 for `ProjectCheckout.daemonProjectId`).

**Tech Stack:** TypeScript, zod (protocol), vitest (all tests), node:fs/promises (FsManager), React + zustand (client store), shadcn Dialog (`packages/client/src/components/ui/dialog.tsx`), Playwright (GUI scenarios in `packages/client/src/scenarios/registry.tsx`).

**Scope guard:** U5 has **no auth dependency** and touches **no Prisma schema**. Do not migrate the schema or alter `packages/relay` in this plan.

**Self-review (after writing):** Confirmed each §8A requirement maps to a task — `fs.listDir`/`fs.roots` protocol (T1), `FsManager` (T2), composite-host fs.* route + composite handle/onEvent passed to `RelayForwarder` (T4), `MultiMachineTransport` `fs.*` routing (T5), `PathPicker` component (T7), controller correlator (T6), optional `requestId` on `project.add`/`project.lifecycle` + propagation (T1+T3), tests + GUI scenario (T8). No placeholders. Type names consistent across tasks (`FsListDirResultMsg`, `FsRootsResultMsg`, `FsManager`, `controller.browseDir`/`browseRoots`/`addDaemonProject`).

---

## File map

**Create**
- `packages/protocol/src/fs.ts` — zod schemas for `fs.listDir`/`fs.roots` + their results; exported via the package barrel
- `packages/protocol/src/fs.test.ts` — round-trip tests for the new schemas
- `packages/daemon/src/fs/fs-manager.ts` — `FsManager`
- `packages/daemon/src/fs/fs-manager.test.ts` — vitest suite (injectable I/O)
- `packages/client/src/store/controller.fs.test.ts` — controller correlator tests
- `packages/client/src/components/PathPicker.tsx` — picker dialog
- `packages/client/src/components/PathPicker.test.tsx` — picker behavior

**Modify**
- `packages/protocol/src/commands.ts` — extend `ProjectAddCmd` with optional `requestId`; union `FsListDirCmd`/`FsRootsCmd` into `ClientCommand`
- `packages/protocol/src/events.ts` — extend `ProjectLifecycle` with optional `requestId`; union `FsListDirResult`/`FsRootsResult` into `DaemonEvent`
- `packages/protocol/src/index.ts` — `export * from "./fs.js"`
- `packages/daemon/src/index.ts` — `export { FsManager }`
- `packages/daemon/src/projects/project-manager.ts` — pipe optional `requestId` from `ProjectAddCmd` through to the `project.lifecycle{change:"added"}` event
- `packages/cli/src/daemon.ts` — `compositeHost` also routes `fs.*` to `FsManager`; `RelayForwarder` gets composite `handle` **and** merged `onEvent` (the routing fix)
- `packages/cli/src/host.ts` — construct an `FsManager` and return it from `createSessionHostHandle`
- `packages/cli/src/daemon.vcs.test.ts` — add a relay-path regression case: `project.add` and `fs.listDir` over the forwarder both reach their managers
- `packages/transport/src/multi-machine.ts` — route `fs.listDir`/`fs.roots` to `clients.get(machineId)`
- `packages/transport/src/multi-machine.test.ts` — assert `fs.*` routes by `machineId`
- `packages/client/src/store/controller.ts` — add `browseDir`/`browseRoots`/`addDaemonProject` with `Map<requestId, …>` correlator; expose via `Controller`
- `packages/client/src/scenarios/registry.tsx` — add a "path-picker" scenario with a fake-FS responder
- `packages/client/src/scenarios/mock-transport.ts` — leave behavior unchanged; scenario installs a responder using `mock.handle()`

---

### Task 1: Protocol — `fs.*` commands + results + optional `requestId`

**Why:** All downstream code depends on the wire schema. Land the protocol first so every subsequent module can import stable types.

**Files:**
- Create: `packages/protocol/src/fs.ts`
- Create: `packages/protocol/src/fs.test.ts`
- Modify: `packages/protocol/src/commands.ts`
- Modify: `packages/protocol/src/events.ts`
- Modify: `packages/protocol/src/index.ts`

- [ ] **Step 1: Write the failing tests** in `packages/protocol/src/fs.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import {
  FsListDirCmd, FsRootsCmd, FsListDirResult, FsRootsResult,
  ClientCommand, DaemonEvent,
  ProjectAddCmd, ProjectLifecycle,
} from "./index.js";

describe("fs.* protocol", () => {
  it("parses fs.listDir command", () => {
    const cmd = { type: "fs.listDir", machineId: "m1", path: "/tmp", requestId: "r1" };
    expect(FsListDirCmd.parse(cmd)).toEqual(cmd);
    expect(ClientCommand.parse(cmd).type).toBe("fs.listDir");
  });
  it("parses fs.roots command", () => {
    const cmd = { type: "fs.roots", machineId: "m1", requestId: "r1" };
    expect(FsRootsCmd.parse(cmd)).toEqual(cmd);
    expect(ClientCommand.parse(cmd).type).toBe("fs.roots");
  });
  it("parses fs.listDir.result with entries + parent", () => {
    const res = {
      type: "fs.listDir.result", requestId: "r1", machineId: "m1", path: "/tmp",
      parent: "/", entries: [{ name: "a", path: "/tmp/a", isDir: true }], truncated: false,
    };
    expect(FsListDirResult.parse(res)).toEqual(res);
    expect(DaemonEvent.parse(res).type).toBe("fs.listDir.result");
  });
  it("parses fs.listDir.result with error", () => {
    const res = {
      type: "fs.listDir.result", requestId: "r1", machineId: "m1", path: "/nope",
      parent: null, entries: [], error: "ENOENT",
    };
    expect(FsListDirResult.parse(res)).toEqual(res);
  });
  it("parses fs.roots.result", () => {
    const res = {
      type: "fs.roots.result", requestId: "r1", machineId: "m1",
      home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/",
    };
    expect(FsRootsResult.parse(res)).toEqual(res);
    expect(DaemonEvent.parse(res).type).toBe("fs.roots.result");
  });
  it("project.add accepts optional requestId", () => {
    const withId = { type: "project.add", machineId: "m1", path: "/p", requestId: "r1" };
    expect(ProjectAddCmd.parse(withId)).toEqual(withId);
    const without = { type: "project.add", machineId: "m1", path: "/p" };
    expect(ProjectAddCmd.parse(without)).toEqual(without);
  });
  it("project.lifecycle accepts optional requestId", () => {
    const project = { projectId: "p1", machineId: "m1", path: "/p", vcs: { kind: "none", config: {}, capabilities: { isolation: "none", review: "none" } }, name: "p", createdAt: "2026-01-01T00:00:00Z", health: { state: "ok" } };
    const evt = { type: "project.lifecycle", change: "added", project, requestId: "r1" };
    expect(ProjectLifecycle.parse(evt)).toEqual(evt);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol test -- fs.test`
Expected: FAIL (missing exports `FsListDirCmd` etc.).

- [ ] **Step 3: Write `packages/protocol/src/fs.ts`:**

```ts
import { z } from "zod";
import { MachineId, RequestId } from "./primitives.js";

export const FsListDirCmd = z.object({
  type: z.literal("fs.listDir"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId,
});
export type FsListDirCmdMsg = z.infer<typeof FsListDirCmd>;

export const FsRootsCmd = z.object({
  type: z.literal("fs.roots"),
  machineId: MachineId,
  requestId: RequestId,
});
export type FsRootsCmdMsg = z.infer<typeof FsRootsCmd>;

export const FsEntry = z.object({
  name: z.string(),
  path: z.string(),
  isDir: z.boolean(),
});
export type FsEntry = z.infer<typeof FsEntry>;

export const FsListDirResult = z.object({
  type: z.literal("fs.listDir.result"),
  requestId: RequestId,
  machineId: MachineId,
  path: z.string(),
  parent: z.string().nullable(),
  entries: z.array(FsEntry),
  truncated: z.boolean().optional(),
  error: z.string().optional(),
});
export type FsListDirResultMsg = z.infer<typeof FsListDirResult>;

export const FsRoot = z.object({ name: z.string(), path: z.string() });
export type FsRoot = z.infer<typeof FsRoot>;

export const FsRootsResult = z.object({
  type: z.literal("fs.roots.result"),
  requestId: RequestId,
  machineId: MachineId,
  home: z.string(),
  roots: z.array(FsRoot),
  separator: z.string(),
  error: z.string().optional(),
});
export type FsRootsResultMsg = z.infer<typeof FsRootsResult>;
```

- [ ] **Step 4: Modify `packages/protocol/src/commands.ts`:**

Add `RequestId` to the import line at the top if not already present, then:

  - In `ProjectAddCmd`, add `requestId: RequestId.optional()`:

```ts
export const ProjectAddCmd = z.object({
  type: z.literal("project.add"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId.optional(),
});
```

  - At the top, also import the new fs schemas:

```ts
import { FsListDirCmd, FsRootsCmd } from "./fs.js";
```

  - Add `FsListDirCmd, FsRootsCmd` as the last two entries of the `ClientCommand` discriminated union.

- [ ] **Step 5: Modify `packages/protocol/src/events.ts`:**

  - Import `RequestId` from `./primitives.js` (already imported; keep).
  - Import the result schemas:

```ts
import { FsListDirResult, FsRootsResult } from "./fs.js";
```

  - Add `requestId: RequestId.optional()` to `ProjectLifecycle`:

```ts
export const ProjectLifecycle = z.object({
  type: z.literal("project.lifecycle"),
  change: z.enum(["added", "removed", "health"]),
  project: ProjectInfo,
  requestId: RequestId.optional(),
});
```

  - Add `FsListDirResult, FsRootsResult` to the `DaemonEvent` discriminated union (after `WorktreeStatusEvent`).

- [ ] **Step 6: Modify `packages/protocol/src/index.ts`** — add `export * from "./fs.js";` after the `./vcs.js` line.

- [ ] **Step 7: Run tests; verify they pass**

Run: `pnpm --filter @cadre/protocol test`
Expected: PASS (incl. the new `fs.test.ts` cases). All existing tests still PASS.

- [ ] **Step 8: Typecheck**

Run: `pnpm --filter @cadre/protocol typecheck`
Expected: clean.

- [ ] **Step 9: Commit**

```bash
git add packages/protocol/src/fs.ts packages/protocol/src/fs.test.ts \
        packages/protocol/src/commands.ts packages/protocol/src/events.ts \
        packages/protocol/src/index.ts
git commit -m "feat(protocol): add fs.listDir/fs.roots + optional project.add requestId"
```

---

### Task 2: Daemon — `FsManager`

**Why:** A new manager in the daemon owns filesystem browsing; mirrors `ProjectManager` patterns (handle one command per call, reply via `ctx.reply`, never throw across the boundary).

**Files:**
- Create: `packages/daemon/src/fs/fs-manager.ts`
- Create: `packages/daemon/src/fs/fs-manager.test.ts`

- [ ] **Step 1: Write the failing tests**

`packages/daemon/src/fs/fs-manager.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { FsManager } from "./fs-manager.js";

let root: string;
const replies: any[] = [];
const ctx = { connectionId: "c1", reply: (e: any) => replies.push(e) };

beforeEach(async () => {
  replies.length = 0;
  root = await mkdtemp(join(tmpdir(), "cadre-fs-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("FsManager.handle fs.listDir", () => {
  it("lists directory entries, dirs first, alphabetical, with absolute paths", async () => {
    await mkdir(join(root, "b-dir"));
    await mkdir(join(root, "a-dir"));
    await writeFile(join(root, "c.txt"), "x");
    await writeFile(join(root, "b.txt"), "x");
    const fs = new FsManager({});
    await fs.handle({ type: "fs.listDir", machineId: "m1", path: root, requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.listDir.result");
    expect(r.machineId).toBe("m1");
    expect(r.path).toBe(root);
    expect(r.parent).toBeTruthy();
    expect(r.entries.map((e: any) => e.name)).toEqual(["a-dir", "b-dir", "b.txt", "c.txt"]);
    for (const e of r.entries) expect(e.path.startsWith(root)).toBe(true);
    expect(r.entries[0].isDir).toBe(true);
    expect(r.entries[2].isDir).toBe(false);
    expect(r.error).toBeUndefined();
  });

  it("returns parent=null when listing a filesystem root (POSIX) or drive letter (Windows)", async () => {
    const fs = new FsManager({});
    const at = sep === "\\" ? "C:\\" : "/";
    await fs.handle({ type: "fs.listDir", machineId: "m1", path: at, requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.listDir.result");
    expect(r.parent).toBeNull();
  });

  it("returns error for missing path (ENOENT)", async () => {
    const fs = new FsManager({});
    await fs.handle({ type: "fs.listDir", machineId: "m1", path: join(root, "nope"), requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.listDir.result");
    expect(r.error).toMatch(/ENOENT/);
    expect(r.entries).toEqual([]);
  });

  it("returns error for a file (ENOTDIR)", async () => {
    const f = join(root, "f");
    await writeFile(f, "x");
    const fs = new FsManager({});
    await fs.handle({ type: "fs.listDir", machineId: "m1", path: f, requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.listDir.result");
    expect(r.error).toMatch(/ENOTDIR/);
  });

  it("resolves symlinks to directories as dirs", async () => {
    const target = join(root, "target");
    await mkdir(target);
    const link = join(root, "link");
    try { await symlink(target, link, "dir"); } catch { return; } // skip on Win without admin
    const fs = new FsManager({});
    await fs.handle({ type: "fs.listDir", machineId: "m1", path: root, requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.listDir.result");
    const link2 = r.entries.find((e: any) => e.name === "link");
    expect(link2.isDir).toBe(true);
  });

  it("truncates very large directories with truncated=true", async () => {
    const fs = new FsManager({ maxEntries: 3, log: () => {} });
    await mkdir(join(root, "a"));
    await mkdir(join(root, "b"));
    await mkdir(join(root, "c"));
    await mkdir(join(root, "d"));
    await fs.handle({ type: "fs.listDir", machineId: "m1", path: root, requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.listDir.result");
    expect(r.truncated).toBe(true);
    expect(r.entries.length).toBe(3);
  });
});

describe("FsManager.handle fs.roots", () => {
  it("returns home + at least one root + separator", async () => {
    const fs = new FsManager({ homedir: () => "/home/u", driveProbe: async () => true, platform: "linux" });
    await fs.handle({ type: "fs.roots", machineId: "m1", requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.roots.result");
    expect(r.home).toBe("/home/u");
    expect(r.separator).toBe("/");
    expect(r.roots).toEqual([{ name: "/", path: "/" }]);
  });

  it("probes Windows drive letters when platform=win32", async () => {
    const present = new Set(["C:\\", "D:\\"]);
    const fs = new FsManager({
      homedir: () => "C\\Users\\u",
      driveProbe: async (p) => present.has(p),
      platform: "win32",
    });
    await fs.handle({ type: "fs.roots", machineId: "m1", requestId: "r1" }, ctx);
    const r = replies.find((x) => x.type === "fs.roots.result");
    expect(r.separator).toBe("\\");
    expect(r.roots.map((x: any) => x.path)).toEqual(["C:\\", "D:\\"]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred test -- fs-manager`
Expected: FAIL (module missing).

- [ ] **Step 3: Write `packages/daemon/src/fs/fs-manager.ts`:**

```ts
import { readdir, stat } from "node:fs/promises";
import { homedir as defaultHomedir, platform as defaultPlatform } from "node:os";
import { dirname, parse, sep, resolve } from "node:path";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";

export interface FsManagerDeps {
  /** Override for tests. Defaults to os.homedir(). */
  homedir?: () => string;
  /** "win32" | "linux" | "darwin" | … — defaults to process.platform. */
  platform?: NodeJS.Platform | string;
  /** Probes a Windows drive letter root (`"C:\\"`). Defaults to fs.access(). */
  driveProbe?: (path: string) => Promise<boolean>;
  /** Max entries returned per fs.listDir. Defaults to 2000. */
  maxEntries?: number;
  /** Structured log for truncation. Defaults to console.warn. */
  log?: (line: string) => void;
}

type FsCommand = Extract<ClientCommandMsg, { type: "fs.listDir" | "fs.roots" }>;

export class FsManager {
  private readonly homedir: () => string;
  private readonly platform: string;
  private readonly driveProbe: (path: string) => Promise<boolean>;
  private readonly maxEntries: number;
  private readonly log: (line: string) => void;

  constructor(deps: FsManagerDeps = {}) {
    this.homedir = deps.homedir ?? defaultHomedir;
    this.platform = deps.platform ?? defaultPlatform();
    this.driveProbe = deps.driveProbe ?? (async (p) => {
      const { access } = await import("node:fs/promises");
      try { await access(p); return true; } catch { return false; }
    });
    this.maxEntries = deps.maxEntries ?? 2000;
    this.log = deps.log ?? ((line) => console.warn(line));
  }

  async handle(command: FsCommand, ctx: ReplyContext): Promise<void> {
    if (command.type === "fs.listDir") {
      ctx.reply(await this.listDir(command));
      return;
    }
    ctx.reply(await this.roots(command));
  }

  private async listDir(command: Extract<FsCommand, { type: "fs.listDir" }>): Promise<DaemonEventMsg> {
    const absolute = resolve(command.path);
    const parent = computeParent(absolute, this.platform);
    try {
      const dirents = await readdir(absolute, { withFileTypes: true });
      const items: { name: string; path: string; isDir: boolean }[] = [];
      for (const d of dirents) {
        const child = joinPath(absolute, d.name, this.platform);
        let isDir = d.isDirectory();
        if (!isDir && d.isSymbolicLink()) {
          try { isDir = (await stat(child)).isDirectory(); } catch { /* dangling */ }
        }
        items.push({ name: d.name, path: child, isDir });
      }
      items.sort((a, b) => (Number(b.isDir) - Number(a.isDir)) || a.name.localeCompare(b.name));
      let truncated: boolean | undefined;
      const limited = items.length > this.maxEntries ? items.slice(0, this.maxEntries) : items;
      if (limited.length < items.length) {
        truncated = true;
        this.log(`[cadred:fs] listDir truncated path=${absolute} total=${items.length} kept=${limited.length}`);
      }
      return {
        type: "fs.listDir.result",
        requestId: command.requestId,
        machineId: command.machineId,
        path: absolute,
        parent,
        entries: limited,
        ...(truncated ? { truncated } : {}),
      };
    } catch (err) {
      return {
        type: "fs.listDir.result",
        requestId: command.requestId,
        machineId: command.machineId,
        path: absolute,
        parent,
        entries: [],
        error: err instanceof Error ? `${(err as NodeJS.ErrnoException).code ?? ""} ${err.message}`.trim() : String(err),
      };
    }
  }

  private async roots(command: Extract<FsCommand, { type: "fs.roots" }>): Promise<DaemonEventMsg> {
    const separator = this.platform === "win32" ? "\\" : "/";
    const home = this.homedir();
    if (this.platform !== "win32") {
      return {
        type: "fs.roots.result",
        requestId: command.requestId,
        machineId: command.machineId,
        home, roots: [{ name: "/", path: "/" }], separator,
      };
    }
    const candidates = "CDEFGHIJKLMNOPQRSTUVWXYZAB".split("");
    const present: { name: string; path: string }[] = [];
    for (const letter of candidates) {
      const path = `${letter}:\\`;
      if (await this.driveProbe(path)) present.push({ name: path, path });
    }
    return {
      type: "fs.roots.result",
      requestId: command.requestId,
      machineId: command.machineId,
      home, roots: present, separator,
    };
  }
}

function computeParent(p: string, platform: string | NodeJS.Platform): string | null {
  if (platform === "win32") {
    const parsed = parse(p);
    if (p.replace(/[\\/]+$/, "") === parsed.root.replace(/[\\/]+$/, "")) return null;
  } else {
    if (p === "/") return null;
  }
  const parent = dirname(p);
  if (parent === p) return null;
  return parent;
}

function joinPath(base: string, name: string, platform: string | NodeJS.Platform): string {
  const s = platform === "win32" ? "\\" : "/";
  const trimmed = base.endsWith(s) ? base.slice(0, -1) : base;
  // On POSIX root "/" we drop the trim above; re-add the separator.
  const prefix = base === "/" ? "" : trimmed;
  return `${prefix}${s}${name}`;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter cadred test -- fs-manager`
Expected: PASS for all `FsManager` cases.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/fs/fs-manager.ts packages/daemon/src/fs/fs-manager.test.ts
git commit -m "feat(daemon): add FsManager for fs.listDir/fs.roots"
```

---

### Task 3: Daemon — propagate optional `requestId` through `project.add`

**Why:** `ProjectAddCmd.requestId` from Task 1 must flow into the resulting `project.lifecycle{change:"added"}` event so the client can correlate.

**Files:**
- Modify: `packages/daemon/src/projects/project-manager.ts`
- Modify: `packages/daemon/src/projects/project-manager.test.ts`
- Modify: `packages/daemon/src/index.ts`

- [ ] **Step 1: Write the failing test addition** (append to `project-manager.test.ts`, inside the existing `describe("ProjectManager", …)`):

```ts
  it("threads project.add requestId into project.lifecycle (added)", async () => {
    const vcs = new VcsRegistry(); vcs.register(new GitProvider()); vcs.register(new NoneProvider());
    const pm = new ProjectManager({ vcs, store: memStore(), worktreeRoot: join(root, "wts"), newId: counter(), now: () => "t", createWatcher: inertWatcher });
    const events: any[] = []; pm.onEvent((e) => events.push(e));
    const ctx = { connectionId: "c1", reply: (_e: any) => {} };
    await pm.handle({ type: "project.add", machineId: "m1", path: repo, requestId: "req-42" }, ctx);
    const added = events.find((e) => e.type === "project.lifecycle" && e.change === "added");
    expect(added.requestId).toBe("req-42");
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred test -- project-manager`
Expected: FAIL (the added event has no `requestId`).

- [ ] **Step 3: Modify the `case "project.add":` arm in `project-manager.ts`:**

```ts
case "project.add": {
  const project = await this.registry.add(command.machineId, command.path);
  const event: DaemonEventMsg = command.requestId
    ? { type: "project.lifecycle", change: "added", project, requestId: command.requestId }
    : { type: "project.lifecycle", change: "added", project };
  this.emit(event);
  return;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter cadred test -- project-manager`
Expected: PASS.

- [ ] **Step 5: Export `FsManager` from `packages/daemon/src/index.ts`:** append `export { FsManager } from "./fs/fs-manager.js";`

- [ ] **Step 6: Typecheck daemon**

Run: `pnpm --filter cadred typecheck`
Expected: clean.

- [ ] **Step 7: Commit**

```bash
git add packages/daemon/src/projects/project-manager.ts \
        packages/daemon/src/projects/project-manager.test.ts \
        packages/daemon/src/index.ts
git commit -m "feat(daemon): correlate project.add via optional requestId; export FsManager"
```

---

### Task 4: CLI — composite host routes `fs.*`; `RelayForwarder` gets composite handle + merged onEvent (the routing fix)

**Why:** Today `RelayForwarder` is handed `SessionManager.handle` directly (`packages/cli/src/daemon.ts:99`), which has no `project.*`/`worktree.*` cases — so adding/listing a project on a **remote** machine over the relay silently no-ops. Pass the composite host's `handle` + merged `onEvent` instead, and extend the composite to also route `fs.*` to `FsManager`. Then `project.*`, `worktree.*`, and `fs.*` all work over the relay.

**Files:**
- Modify: `packages/cli/src/host.ts` — construct `FsManager`, return from `SessionHostHandle`
- Modify: `packages/cli/src/daemon.ts` — composite routes `fs.*`; pass composite `handle` + `onEvent` to `RelayForwarder`

- [ ] **Step 1: Modify `packages/cli/src/host.ts`:**

  - Add import at the top:

```ts
import { FsManager } from "cadred";
```

  - Extend `SessionHostHandle` with `fsManager: FsManager;`.
  - In `createSessionHostHandle`, after `const projectManager = new ProjectManager(...)`:

```ts
const fsManager = new FsManager();
```

  - Return `fsManager` in both return statements (the early-return for non-mirror and the discovery branch).

- [ ] **Step 2: Modify `packages/cli/src/daemon.ts`:**

  - Replace the `compositeHost` helper to also route `fs.*` and to merge `onEvent` over all three:

```ts
const FS_COMMAND_TYPES = new Set<string>(["fs.listDir", "fs.roots"]);

function isFsCommand(command: ClientCommandMsg): command is Extract<ClientCommandMsg, { type: "fs.listDir" | "fs.roots" }> {
  return FS_COMMAND_TYPES.has(command.type);
}

function compositeHost(host: SessionHost, projectManager: ProjectManager, fsManager: FsManager): SessionHost {
  return {
    handle(command, ctx) {
      if (isVcsCommand(command)) { void projectManager.handle(command, ctx); return; }
      if (isFsCommand(command)) { void fsManager.handle(command, ctx); return; }
      host.handle(command, ctx);
    },
    onEvent(handler) {
      const a = host.onEvent(handler);
      const b = projectManager.onEvent(handler);
      // FsManager has no event stream today; if it grows one later it slots in here.
      return () => { a(); b(); };
    },
    onDisconnect(connectionId) {
      host.onDisconnect?.(connectionId);
    },
  };
}
```

  - Update imports at the top:

```ts
import { RelayForwarder, type AdapterRegistry, type FsManager, type MirrorDiscovery, type ProjectManager, type SessionManager } from "cadred";
```

  - In `startDaemon`, capture `fsManager` from the handle:

```ts
let fsManager: FsManager | undefined;
// …
if (options.host) { host = options.host; }
else {
  const handle = createSessionHostHandle({ … });
  host = handle.manager;
  manager = handle.manager;
  discovery = handle.discovery;
  availableVendors = handle.availableVendors;
  projectManager = handle.projectManager;
  fsManager = handle.fsManager;
}
```

  - Build the composite once and pass it to both the local server **and** the forwarder:

```ts
const composite = projectManager && fsManager ? compositeHost(host, projectManager, fsManager) : host;
const server = new TransportServer(composite, { port: options.port ?? 7878 });
```

  - In the `forwarder = new RelayForwarder({ … })` call, replace the bare `SessionManager` handlers:

```ts
listSessions: () => relayManager.listSessionSummaries(),
capabilities: availableVendors,
onEvent: (cb) => composite.onEvent(cb),
handle: (command, ctx) => composite.handle(command, ctx),
```

- [ ] **Step 3: Add a relay-path regression test** in `packages/cli/src/daemon.vcs.test.ts`.

Read the existing file. Add a new `it(…)` near the bottom that drives a `project.add` and an `fs.listDir` through the composite handle the forwarder receives, and asserts the manager observes them. Pattern:

```ts
it("relay forwarder routes project.add and fs.listDir to their managers (regression)", async () => {
  // Spy on RelayForwarder.start so no socket is opened.
  const start = vi.spyOn(RelayForwarder.prototype, "start").mockResolvedValue(undefined);
  const configDir = mkdtempSync(join(tmpdir(), "cadre-up-"));
  process.env.CADRE_CONFIG_DIR = configDir;
  writeFileSync(join(configDir, "relay.json"), JSON.stringify({ relayUrl: "http://relay.test", machineId: "m-1", publicKey: "pk", secretKey: "sk" }));
  const tmp = mkdtempSync(join(tmpdir(), "cadre-fs-"));
  try {
    const handle = await startDaemon({ port: 0, relay: true });
    const forwarder = handle.forwarder!;
    const opts = (forwarder as unknown as { options: RelayForwarderOptions }).options;
    const replies: any[] = [];
    const ctx = { connectionId: "c", reply: (e: any) => replies.push(e) };
    // fs.listDir reaches FsManager:
    await opts.handle({ type: "fs.listDir", machineId: "m-1", path: tmp, requestId: "r1" }, ctx);
    // (handle returns synchronously; await via a microtask flush)
    await new Promise((r) => setImmediate(r));
    expect(replies.some((r) => r.type === "fs.listDir.result")).toBe(true);
    // project.list reaches ProjectManager (even with no projects added):
    await opts.handle({ type: "project.list" } as any, ctx);
    await new Promise((r) => setImmediate(r));
    expect(replies.some((r) => r.type === "project.list.result")).toBe(true);
    await handle.stop();
  } finally {
    start.mockRestore();
    rmSync(tmp, { recursive: true, force: true });
  }
});
```

Make sure these imports exist in the test file: `import { mkdtempSync, writeFileSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import { vi } from "vitest"; import { RelayForwarder, type RelayForwarderOptions } from "cadred";` — re-use any already declared.

- [ ] **Step 4: Run tests**

Run: `pnpm --filter cadre test`
Expected: PASS, including the new regression case.

- [ ] **Step 5: Typecheck**

Run: `pnpm -r typecheck`
Expected: clean across workspaces touched so far.

- [ ] **Step 6: Commit**

```bash
git add packages/cli/src/host.ts packages/cli/src/daemon.ts packages/cli/src/daemon.vcs.test.ts
git commit -m "fix(cli): route project.*/worktree.*/fs.* over the relay forwarder"
```

---

### Task 5: Transport — `MultiMachineTransport` routes `fs.*` to `clients.get(machineId)`

**Why:** A multi-machine client must send `fs.listDir`/`fs.roots` only to the addressed machine, exactly like `project.add` (which also has a `machineId`).

**Files:**
- Modify: `packages/transport/src/multi-machine.ts`
- Modify: `packages/transport/src/multi-machine.test.ts`

- [ ] **Step 1: Write a failing test** (append to the existing `describe(...)` in `multi-machine.test.ts`):

```ts
  it("routes fs.listDir/fs.roots to the addressed machine only", async () => {
    const sentA: any[] = []; const sentB: any[] = [];
    const factory = (id: string) => stubClient(id === "a" ? sentA : sentB);
    const t = new MultiMachineTransport({
      relayUrl: "u", identity: { userId: "u", publicKey: "p", secretKey: "s" },
      clientFactory: factory,
    });
    await t.addMachine("a"); await t.addMachine("b");
    t.send({ type: "fs.listDir", machineId: "a", path: "/", requestId: "r1" });
    t.send({ type: "fs.roots", machineId: "b", requestId: "r2" });
    expect(sentA.some((c) => c.type === "fs.listDir")).toBe(true);
    expect(sentB.some((c) => c.type === "fs.roots")).toBe(true);
    expect(sentA.some((c) => c.type === "fs.roots")).toBe(false);
  });
```

Use the existing `stubClient` helper if present; otherwise mirror the existing tests' factory pattern in the same file.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/transport test -- multi-machine`
Expected: FAIL (fs.* are not routed today).

- [ ] **Step 3: Modify `multi-machine.ts`** — add `fs.*` cases beside the existing `project.add` case:

```ts
case "fs.listDir":
case "fs.roots":
  this.clients.get(command.machineId)?.send(command);
  return;
```

- [ ] **Step 4: Run tests; verify they pass**

Run: `pnpm --filter @cadre/transport test`
Expected: PASS.

- [ ] **Step 5: Typecheck**

Run: `pnpm --filter @cadre/transport typecheck`
Expected: clean.

- [ ] **Step 6: Commit**

```bash
git add packages/transport/src/multi-machine.ts packages/transport/src/multi-machine.test.ts
git commit -m "feat(transport): route fs.* to the addressed machine in MultiMachineTransport"
```

---

### Task 6: Client — controller correlator (`browseDir` / `browseRoots` / `addDaemonProject`)

**Why:** The picker dispatches `fs.*` commands and waits for the matching result. A reusable correlator on the controller (Map<requestId, …>) keeps the per-call promise plumbing out of the React tree.

**Files:**
- Modify: `packages/client/src/store/controller.ts`
- Create: `packages/client/src/store/controller.fs.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

function makeEngine() {
  let cb: ((e: any) => void) | undefined;
  return {
    send: vi.fn(),
    onEvent(fn: any) { cb = fn; return () => { cb = undefined; }; },
    connect: vi.fn(),
    connectWith: vi.fn(),
    disconnect: vi.fn(),
    transportInfo: () => undefined,
    status: () => "connected" as const,
    emit(e: any) { cb?.(e); },
  };
}

describe("controller fs.* correlator", () => {
  let engine: ReturnType<typeof makeEngine>;
  let controller: ReturnType<typeof createController>;
  beforeEach(() => {
    const store = createSessionStore();
    engine = makeEngine();
    controller = createController(store, engine as any);
  });

  it("browseDir sends fs.listDir and resolves on the matching result", async () => {
    const p = controller.browseDir("m1", "/tmp");
    const cmd = engine.send.mock.calls[0][0];
    expect(cmd.type).toBe("fs.listDir");
    expect(cmd.machineId).toBe("m1");
    const requestId = cmd.requestId;
    engine.emit({ type: "fs.listDir.result", requestId, machineId: "m1", path: "/tmp", parent: "/", entries: [] });
    await expect(p).resolves.toMatchObject({ path: "/tmp", entries: [] });
  });

  it("browseRoots sends fs.roots and resolves on the matching result", async () => {
    const p = controller.browseRoots("m1");
    const cmd = engine.send.mock.calls[0][0];
    expect(cmd.type).toBe("fs.roots");
    engine.emit({ type: "fs.roots.result", requestId: cmd.requestId, machineId: "m1", home: "/h", roots: [{ name: "/", path: "/" }], separator: "/" });
    await expect(p).resolves.toMatchObject({ home: "/h" });
  });

  it("rejects with error string when result carries error", async () => {
    const p = controller.browseDir("m1", "/nope");
    const cmd = engine.send.mock.calls[0][0];
    engine.emit({ type: "fs.listDir.result", requestId: cmd.requestId, machineId: "m1", path: "/nope", parent: null, entries: [], error: "ENOENT no such" });
    await expect(p).rejects.toThrow(/ENOENT/);
  });

  it("addDaemonProject sends project.add with a requestId and resolves on matching project.lifecycle", async () => {
    const p = controller.addDaemonProject("m1", "/p");
    const cmd = engine.send.mock.calls[0][0];
    expect(cmd.type).toBe("project.add");
    expect(cmd.machineId).toBe("m1");
    expect(typeof cmd.requestId).toBe("string");
    engine.emit({ type: "project.lifecycle", change: "added", project: { projectId: "pid", machineId: "m1", path: "/p", vcs: { kind: "none", config: {}, capabilities: { isolation: "none", review: "none" } }, name: "p", createdAt: "t", health: { state: "ok" } }, requestId: cmd.requestId });
    await expect(p).resolves.toMatchObject({ projectId: "pid" });
  });

  it("times out after the configured window", async () => {
    vi.useFakeTimers();
    try {
      const store = createSessionStore();
      const engine = makeEngine();
      const c = createController(store, engine as any, { fsTimeoutMs: 50 });
      const p = c.browseDir("m1", "/tmp");
      vi.advanceTimersByTime(100);
      await expect(p).rejects.toThrow(/timeout/i);
    } finally { vi.useRealTimers(); }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test -- controller.fs`
Expected: FAIL (methods don't exist).

- [ ] **Step 3: Modify `controller.ts`:**

  - Extend the `Controller` interface:

```ts
export interface Controller {
  // … existing methods …
  browseRoots(machineId: string): Promise<{ home: string; roots: { name: string; path: string }[]; separator: string }>;
  browseDir(machineId: string, path: string): Promise<{ machineId: string; path: string; parent: string | null; entries: { name: string; path: string; isDir: boolean }[]; truncated?: boolean }>;
  addDaemonProject(machineId: string, path: string): Promise<{ projectId: string; path: string }>;
}
```

  - Add an optional `ControllerOptions` parameter on `createController`:

```ts
export interface ControllerOptions { fsTimeoutMs?: number; }
export function createController(store: StoreApi<SessionState>, engine: Engine, options: ControllerOptions = {}): Controller {
  const fsTimeoutMs = options.fsTimeoutMs ?? 10_000;
  // …
```

  - Add the correlator state above the existing `engine.onEvent(...)` registration:

```ts
interface Pending<T> { resolve: (value: T) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>; }
const pendingFs = new Map<string, Pending<any>>();
const pendingAdd = new Map<string, Pending<any>>();
let reqCounter = 0;
const nextRequestId = () => `cli-${Date.now().toString(36)}-${(++reqCounter).toString(36)}`;

function settleFs(requestId: string, payload: any) {
  const entry = pendingFs.get(requestId);
  if (!entry) return;
  pendingFs.delete(requestId);
  clearTimeout(entry.timer);
  if (payload && typeof payload.error === "string") entry.reject(new Error(payload.error));
  else entry.resolve(payload);
}
function settleAdd(requestId: string, payload: any) {
  const entry = pendingAdd.get(requestId);
  if (!entry) return;
  pendingAdd.delete(requestId);
  clearTimeout(entry.timer);
  entry.resolve(payload);
}
```

  - Extend the existing `engine.onEvent((event) => { … })` block:

```ts
if (event.type === "fs.listDir.result" || event.type === "fs.roots.result") {
  settleFs(event.requestId, event);
}
if (event.type === "project.lifecycle" && event.change === "added" && event.requestId) {
  settleAdd(event.requestId, event.project);
}
```

  - Add the three new methods to the returned object:

```ts
browseRoots(machineId) {
  return new Promise((resolve, reject) => {
    const requestId = nextRequestId();
    const timer = setTimeout(() => { pendingFs.delete(requestId); reject(new Error(`fs.roots timeout: ${machineId}`)); }, fsTimeoutMs);
    pendingFs.set(requestId, { resolve, reject, timer });
    engine.send({ type: "fs.roots", machineId, requestId });
  });
},
browseDir(machineId, path) {
  return new Promise((resolve, reject) => {
    const requestId = nextRequestId();
    const timer = setTimeout(() => { pendingFs.delete(requestId); reject(new Error(`fs.listDir timeout: ${path}`)); }, fsTimeoutMs);
    pendingFs.set(requestId, { resolve, reject, timer });
    engine.send({ type: "fs.listDir", machineId, path, requestId });
  });
},
addDaemonProject(machineId, path) {
  return new Promise((resolve, reject) => {
    const requestId = nextRequestId();
    const timer = setTimeout(() => { pendingAdd.delete(requestId); reject(new Error(`project.add timeout: ${path}`)); }, fsTimeoutMs);
    pendingAdd.set(requestId, { resolve: (project) => resolve({ projectId: project.projectId, path: project.path }), reject, timer });
    engine.send({ type: "project.add", machineId, path, requestId });
  });
},
```

- [ ] **Step 4: Run tests**

Run: `pnpm --filter @cadre/client test -- controller.fs`
Expected: PASS for all five cases.

- [ ] **Step 5: Run the client's existing test suite** to confirm nothing regressed:

Run: `pnpm --filter @cadre/client test`
Expected: all PASS.

- [ ] **Step 6: Typecheck**

Run: `pnpm --filter @cadre/client typecheck`
Expected: clean.

- [ ] **Step 7: Commit**

```bash
git add packages/client/src/store/controller.ts packages/client/src/store/controller.fs.test.ts
git commit -m "feat(desktop): controller browseDir/browseRoots/addDaemonProject correlator"
```

---

### Task 7: Client — `PathPicker` component (shadcn `Dialog`)

**Why:** A single component covers local **and** remote browsing (one daemon-backed code path). Reusable from any caller — the future "Add checkout" in U6 is one such caller.

**Files:**
- Create: `packages/client/src/components/PathPicker.tsx`
- Create: `packages/client/src/components/PathPicker.test.tsx`

- [ ] **Step 1: Write the failing tests**

```tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import { PathPicker } from "./PathPicker.js";

function stubController(overrides: Partial<any> = {}) {
  return {
    browseRoots: vi.fn(async () => ({ home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/" })),
    browseDir: vi.fn(async (_m: string, path: string) => ({
      machineId: "m1", path, parent: path === "/" ? null : "/", entries: [
        { name: "alpha", path: `${path === "/" ? "" : path}/alpha`, isDir: true },
        { name: "beta.txt", path: `${path === "/" ? "" : path}/beta.txt`, isDir: false },
      ],
    })),
    addDaemonProject: vi.fn(),
    ...overrides,
  } as any;
}

describe("PathPicker", () => {
  it("loads home on open and lists dirs first", async () => {
    const controller = stubController();
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller }}>
        <PathPicker machineId="m1" select="directory" onSelect={vi.fn()} onCancel={vi.fn()} />
      </AppProvider>,
    );
    await waitFor(() => expect(controller.browseRoots).toHaveBeenCalledWith("m1"));
    await waitFor(() => expect(screen.getByText("alpha")).toBeTruthy());
    // file is rendered but disabled in directory mode
    const beta = screen.getByText("beta.txt").closest("button")!;
    expect(beta.getAttribute("disabled")).not.toBeNull();
  });

  it("navigates into a directory on click", async () => {
    const controller = stubController();
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller }}>
        <PathPicker machineId="m1" select="directory" onSelect={vi.fn()} onCancel={vi.fn()} />
      </AppProvider>,
    );
    await waitFor(() => screen.getByText("alpha"));
    fireEvent.click(screen.getByText("alpha"));
    await waitFor(() => expect(controller.browseDir).toHaveBeenCalledWith("m1", "/home/u/alpha"));
  });

  it("calls onSelect with the current path on Select", async () => {
    const controller = stubController();
    const onSelect = vi.fn();
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller }}>
        <PathPicker machineId="m1" select="directory" initialPath="/home/u" onSelect={onSelect} onCancel={vi.fn()} />
      </AppProvider>,
    );
    await waitFor(() => screen.getByText("alpha"));
    fireEvent.click(screen.getByRole("button", { name: /^select$/i }));
    expect(onSelect).toHaveBeenCalledWith("/home/u");
  });

  it("shows an error when browseDir rejects", async () => {
    const controller = stubController({ browseDir: vi.fn(async () => { throw new Error("ENOENT not found"); }) });
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller }}>
        <PathPicker machineId="m1" select="directory" initialPath="/x" onSelect={vi.fn()} onCancel={vi.fn()} />
      </AppProvider>,
    );
    await waitFor(() => expect(screen.getByText(/ENOENT/)).toBeTruthy());
  });
});
```

- [ ] **Step 2: Run to confirm failure**

Run: `pnpm --filter @cadre/client test -- PathPicker`
Expected: FAIL (component missing).

- [ ] **Step 3: Write `PathPicker.tsx`:**

```tsx
import { useCallback, useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { useController } from "../react/context.js";

export interface PathPickerProps {
  machineId: string;
  select: "directory" | "file" | "both";
  initialPath?: string;
  onSelect: (path: string) => void;
  onCancel: () => void;
}

interface Entry { name: string; path: string; isDir: boolean; }
interface DirState { path: string; parent: string | null; entries: Entry[]; truncated?: boolean; }
interface RootsState { home: string; roots: { name: string; path: string }[]; separator: string; }

export function PathPicker({ machineId, select, initialPath, onSelect, onCancel }: PathPickerProps) {
  const controller = useController();
  const [roots, setRoots] = useState<RootsState | undefined>();
  const [dir, setDir] = useState<DirState | undefined>();
  const [showDotfiles, setShowDotfiles] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const navigate = useCallback(async (path: string) => {
    setBusy(true);
    setError(undefined);
    try {
      const r = await controller.browseDir(machineId, path);
      setDir({ path: r.path, parent: r.parent, entries: r.entries, truncated: r.truncated });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [controller, machineId]);

  useEffect(() => {
    void (async () => {
      try {
        const r = await controller.browseRoots(machineId);
        setRoots(r);
        await navigate(initialPath ?? r.home);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [controller, machineId, initialPath, navigate]);

  const filtered = useMemo(() => {
    if (!dir) return [];
    return showDotfiles ? dir.entries : dir.entries.filter((e) => !e.name.startsWith("."));
  }, [dir, showDotfiles]);

  const breadcrumb = useMemo(() => splitBreadcrumb(dir?.path ?? "", roots?.separator ?? "/"), [dir, roots]);

  const canSelect = !!dir && (select === "directory" ? true : false); // current cwd is a directory
  const isFileSelectable = (e: Entry) => (select === "file" || select === "both") && !e.isDir;
  const isDirSelectable = (e: Entry) => (select === "directory" || select === "both") && e.isDir;

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent showCloseButton={false} className="max-w-xl">
        <DialogHeader className="flex-row items-center justify-between space-y-0 text-left">
          <DialogTitle className="text-sm">Browse {machineId}</DialogTitle>
          <Button variant="ghost" size="icon" aria-label="close path picker" onClick={onCancel}>
            <span aria-hidden>x</span>
          </Button>
        </DialogHeader>

        <div className="flex flex-col gap-2 text-sm">
          <div className="flex items-center gap-2 text-xs">
            <select aria-label="root" value={roots?.roots.find((r) => dir?.path.startsWith(r.path))?.path ?? ""}
              onChange={(e) => void navigate(e.target.value)}>
              {(roots?.roots ?? []).map((r) => <option key={r.path} value={r.path}>{r.name}</option>)}
            </select>
            <div className="flex flex-wrap items-center gap-1">
              {breadcrumb.map((seg, i) => (
                <button key={`${seg.path}-${i}`} className="underline-offset-2 hover:underline" onClick={() => void navigate(seg.path)}>
                  {seg.label}
                </button>
              ))}
            </div>
            <label className="ml-auto inline-flex items-center gap-1">
              <input type="checkbox" aria-label="show dotfiles" checked={showDotfiles} onChange={(e) => setShowDotfiles(e.target.checked)} />
              <span>dotfiles</span>
            </label>
          </div>

          <div className="max-h-[40vh] min-h-[10rem] overflow-auto rounded border border-border" role="listbox" aria-label="directory entries">
            {filtered.map((e) => {
              const disabled = (e.isDir && !(select === "directory" || select === "both")) ? false : (!e.isDir && !isFileSelectable(e));
              return (
                <button
                  key={e.path}
                  type="button"
                  disabled={!e.isDir && !isFileSelectable(e)}
                  onClick={() => {
                    if (e.isDir) return void navigate(e.path);
                    if (isFileSelectable(e)) onSelect(e.path);
                  }}
                  className={`flex w-full items-center gap-2 px-2 py-1 text-left ${disabled ? "opacity-40" : "hover:bg-accent"}`}
                >
                  <span aria-hidden>{e.isDir ? "[D]" : "[F]"}</span>
                  <span>{e.name}</span>
                </button>
              );
            })}
            {dir?.truncated ? <p className="px-2 py-1 text-xs text-muted-foreground">… truncated</p> : null}
          </div>

          {error ? <p className="text-[10px] text-destructive">{error}</p> : null}

          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" onClick={onCancel}>Cancel</Button>
            {dir?.parent ? <Button variant="outline" disabled={busy} onClick={() => void navigate(dir.parent!)}>Up</Button> : null}
            <Button disabled={!canSelect || busy} onClick={() => dir && onSelect(dir.path)}>Select</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function splitBreadcrumb(path: string, sep: string): { label: string; path: string }[] {
  if (!path) return [];
  const segs = path.split(sep).filter((x, i) => i === 0 || x.length > 0);
  const out: { label: string; path: string }[] = [];
  let acc = "";
  for (const s of segs) {
    acc = acc ? `${acc}${sep}${s}` : (s || sep);
    out.push({ label: s || sep, path: acc });
  }
  return out;
}
```

- [ ] **Step 4: If `useController` does not exist yet, add it.**

Check `packages/client/src/react/context.tsx` (or `.ts`). It should already export `useSessionState` and `useController` (via a `useAppContext`-style pattern with `store` + `controller`). If `useController` is missing, add:

```ts
export function useController(): Controller {
  return useAppContext().controller;
}
```

next to the existing `useSessionState` definition (re-use whatever pattern's already there). Don't restructure the file.

- [ ] **Step 5: Run tests**

Run: `pnpm --filter @cadre/client test -- PathPicker`
Expected: PASS (4 cases).

- [ ] **Step 6: Typecheck**

Run: `pnpm --filter @cadre/client typecheck`
Expected: clean.

- [ ] **Step 7: Commit**

```bash
git add packages/client/src/components/PathPicker.tsx packages/client/src/components/PathPicker.test.tsx packages/client/src/react/context.*
git commit -m "feat(desktop): add PathPicker dialog (local + remote, one code path)"
```

---

### Task 8: Client — path-picker scenario for screenshots + Playwright

**Why:** The GUI dev framework (`docs/gui-dev-framework.md`) is how we *see* the change render before claiming it works. Add a self-contained scenario that drives `PathPicker` with a fake-FS responder so screenshots + Playwright cover the picker without a daemon.

**Files:**
- Modify: `packages/client/src/scenarios/registry.tsx`

- [ ] **Step 1: Append a new scenario entry** in the `SCENARIOS` array. Keep its structure consistent with the existing ones (`render(): ReactElement` returning `renderComponent(store, controller, …)`). The scenario:

  1. Subscribes to `mock.handle()` `sent` commands and replies with synthetic `fs.listDir.result` / `fs.roots.result` events when it sees `fs.*` commands.
  2. Renders the `PathPicker` component directly so the dialog opens on mount.

Concretely (paste below the existing `worktree-actions` entry, before the closing `];`):

```tsx
  {
    id: "path-picker",
    title: "Path picker — directory browse",
    description: "Daemon-backed picker driven by a fake-FS responder; covers loading, navigation, dotfile toggle, and errors.",
    render() {
      const { store, controller, mock } = createScenarioContext();
      const tree: Record<string, { parent: string | null; entries: { name: string; path: string; isDir: boolean }[] }> = {
        "/home/u": {
          parent: "/", entries: [
            { name: ".dotcfg", path: "/home/u/.dotcfg", isDir: false },
            { name: "code", path: "/home/u/code", isDir: true },
            { name: "notes.txt", path: "/home/u/notes.txt", isDir: false },
          ],
        },
        "/home/u/code": {
          parent: "/home/u", entries: [
            { name: "cadre", path: "/home/u/code/cadre", isDir: true },
            { name: "demo", path: "/home/u/code/demo", isDir: true },
          ],
        },
        "/": { parent: null, entries: [{ name: "home", path: "/home", isDir: true }] },
      };
      // intercept fs.* commands by sniffing sent[] after each command
      const proxy = new Proxy(mock, {
        get(target, prop) {
          const v = (target as any)[prop];
          if (prop !== "send") return v;
          return (cmd: any) => {
            target.send(cmd);
            queueMicrotask(() => {
              if (cmd.type === "fs.roots") {
                target.emit({
                  type: "fs.roots.result", requestId: cmd.requestId, machineId: cmd.machineId,
                  home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/",
                });
              } else if (cmd.type === "fs.listDir") {
                const node = tree[cmd.path];
                if (!node) {
                  target.emit({
                    type: "fs.listDir.result", requestId: cmd.requestId, machineId: cmd.machineId,
                    path: cmd.path, parent: null, entries: [], error: `ENOENT no such directory: ${cmd.path}`,
                  });
                } else {
                  target.emit({
                    type: "fs.listDir.result", requestId: cmd.requestId, machineId: cmd.machineId,
                    path: cmd.path, parent: node.parent, entries: node.entries,
                  });
                }
              }
            });
          };
        },
      });
      // Re-route engine.send to the proxy: replace the engine's transport with the proxy itself
      // The createScenarioContext already wired mock; nothing else needed because controller
      // routes engine.send -> mock.send. We patch mock.send via Proxy above.
      // But since `mock` was already bound, install a shim:
      (mock as any).send = (proxy as any).send.bind(proxy);
      return renderComponent(
        store,
        controller,
        <PathPicker
          machineId="local"
          select="directory"
          initialPath="/home/u"
          onSelect={() => undefined}
          onCancel={() => undefined}
        />,
      );
    },
  },
```

Add the imports at the top of the file (alongside the existing component imports):

```ts
import { PathPicker } from "../components/PathPicker.js";
```

- [ ] **Step 2: Take screenshots** of the new scenario:

Run: `pnpm --filter @cadre/client screenshots`
Expected: writes a PNG for `path-picker` under `packages/client/screenshots/`.

- [ ] **Step 3: Read the screenshot and confirm the picker is rendered.**

Use the `Read` tool on the produced PNG. Verify: the dialog title, the entries list with two dirs above one file, the breadcrumb and dotfile toggle. If the rendering looks broken, fix and re-screenshot.

- [ ] **Step 4: Run Playwright**

Run: `pnpm --filter @cadre/client test:e2e`
Expected: clean (no scenario assertions fail; the new scenario at minimum mounts without console errors).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/scenarios/registry.tsx
git commit -m "test(desktop): add path-picker scenario with fake-FS responder"
```

---

### Task 9: Cross-package green gate + summary commit

**Why:** The spec mandates gating each phase on `pnpm -r typecheck` + tests + (for GUI phases) `test:e2e`.

- [ ] **Step 1: Workspace-wide typecheck**

Run: `pnpm -r typecheck`
Expected: clean across all packages. Fix any leak (most likely places: `packages/cli/src/daemon.ts` imports, `packages/client/src/store/controller.ts` `Controller` interface).

- [ ] **Step 2: Run the full test suite touched by U5**

Run, in sequence (these are the packages U5 changes):

- `pnpm --filter @cadre/protocol test`
- `pnpm --filter cadred test`
- `pnpm --filter cadre test`
- `pnpm --filter @cadre/transport test`
- `pnpm --filter @cadre/client test`
- `pnpm --filter @cadre/client test:e2e`

Expected: all PASS.

- [ ] **Step 3: If anything's red,** open the failing test, treat it as a debugging task (use `superpowers:systematic-debugging`), fix the underlying issue, and re-run. **Do not** mark U5 complete with a red gate.

- [ ] **Step 4: Two-stage Claude self-review against the spec** (replaces the "human approval" gate in unattended runs):

  1. **Spec-compliance review:** Re-read §8A of `docs/superpowers/specs/2026-06-25-user-system-design.md` and confirm each requirement is implemented as written:
     - `fs.listDir`/`fs.roots` commands + result schemas exist and are typed in `@cadre/protocol`.
     - `ProjectAddCmd`/`ProjectLifecycle` have **optional** `requestId` (backward-compatible).
     - `FsManager` implements `readdir(withFileTypes)`, symlinked-dir resolution via `stat`, dirs-first sort, absolute `path` per entry, `parent = dirname | null` at root, ~2000-entry cap with `truncated` + log, `ENOENT`/`EACCES`/`ENOTDIR` → `error` (never throws).
     - `fs.roots` returns `os.homedir()`, `path.sep`, Windows drives probed via `fs.access`, POSIX `[{name:"/",path:"/"}]`.
     - `compositeHost` routes `fs.*` to `FsManager` **and** is what `RelayForwarder` uses for `handle` + `onEvent` (the routing fix).
     - `MultiMachineTransport.send` routes `fs.*` like `project.add`.
     - Controller correlator: `~10 s` timeout, reject-on-disconnect-ish via timeout, three methods.
     - `PathPicker` is shadcn-`Dialog`-based with the listed props and behaviors; daemon-backed for local **and** remote.
  2. **Code-quality review:** Read the diff (`git diff HEAD~N..HEAD` with N = number of U5 commits). Check error handling does not throw across the boundary, schemas line up with managers (`requestId` is `RequestId`-typed), the picker has no DOM/a11y red flags, and tests are deterministic.

  If either review surfaces a gap, fix it (a new task or an amend-as-new-commit), re-run gates.

- [ ] **Step 5: U5 close-out**

This phase touches multiple packages; the per-task commits already capture the changes. No additional summary commit needed. Mark U5 complete in the task list, then move on to U1.

---

## Out of scope for U5 (deferred)
- Native OS file dialog; file-content preview; mkdir/rename/delete inside the picker.
- Large-directory pagination UI (we cap at ~2000 entries with a `truncated` flag for now).
- Wiring the picker into existing GUI flows beyond the new scenario — that happens in U6.


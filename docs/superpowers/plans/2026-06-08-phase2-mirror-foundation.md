# Phase 2 Plan 1 — Foundation + Claude Read-Only Mirror

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Discover human-started Claude Code sessions on the local machine, mirror their transcript JSONL as a read-only session through the existing Phase 1 engine, and surface them read-only in the client.

**Architecture:** A human-started session is modeled as a read-only `AgentSession` whose `events` come from tailing the session's `~/.claude/projects/<cwd>/<id>.jsonl` file (mirror-as-adapter, DESIGN.md §6.2). A new `MirrorDiscovery` component in `cadred` finds transcript files and *adopts* each into the existing `Session` wrapper via a new `SessionManager.adopt()` method, so buffering, seq, `session.attach` replay, `session.lifecycle`, and transport broadcast all work unchanged. Writes to a mirrored session are rejected. This plan covers Claude only; Codex is Plan 3.

**Tech Stack:** TypeScript (ESM, NodeNext), Zod (protocol), Vitest (tests), `chokidar` (recursive root-watching, daemon only), Node built-in `fs` (per-file tailing). React for the client UI guard.

**Spec:** `docs/superpowers/specs/2026-06-08-phase2-readonly-mirror-design.md` (§3 protocol, §4 tail adapters, §5 discovery, §8 client UI, §9 testing).

---

## File Structure

**Create:**
- `packages/adapter/src/mirror/tail.ts` — `FileTailer`: polls a growing file, yields complete lines. Pure scheduling-free `poll()` for deterministic tests.
- `packages/adapter/src/mirror/tail.test.ts`
- `packages/adapter/src/claude-tail/locate.ts` — `locateClaude(path)` → `{ vendor, sessionId, cwd, resumeId }` from filename + first transcript line.
- `packages/adapter/src/claude-tail/locate.test.ts`
- `packages/adapter/src/claude-tail/adapter.ts` — `ClaudeTailAdapter` (read-only `AgentSession`; `send`/`respondPermission` reject).
- `packages/adapter/src/claude-tail/adapter.test.ts`
- `packages/daemon/src/mirror-discovery.ts` — `MirrorDiscovery`: scan roots, freshness filter, adopt, idle→ended.
- `packages/daemon/src/mirror-discovery.test.ts`

**Modify:**
- `packages/protocol/src/events.ts` — add `SessionClass` enum + `class` field on `SessionSummary`.
- `packages/protocol/src/events.test.ts` — cover the new field + default.
- `packages/adapter/src/index.ts` — export `FileTailer`, `ClaudeTailAdapter`, `locateClaude`.
- `packages/daemon/src/manager.ts` — set `class` on spawn; add `adopt()`, `markStatus()`; read-only guard in `input()`/`decision()`.
- `packages/daemon/src/manager.protocol.test.ts` (or a new `manager.mirror.test.ts`) — guard + adopt tests.
- `packages/daemon/src/index.ts` — export `MirrorDiscovery`.
- `packages/daemon/package.json` — add `chokidar` dependency.
- `packages/cli/src/host.ts` — wire `MirrorDiscovery` into the daemon (real roots, opt-in).
- `packages/client/src/components/MessageInput.tsx` — disable composer for `class === "human-started"`.
- `packages/client/src/components/SessionSidebar.tsx` — read-only badge.

---

## Conventions (read before starting)

- Tests: Vitest, colocated `*.test.ts`, `import { describe, it, expect } from "vitest"`. The repo's async settle helper is `const flush = () => new Promise((resolve) => setTimeout(resolve, 10));`.
- Imports use explicit `.js` extensions (NodeNext): `import { X } from "./x.js"`.
- Per-package commands (run from repo root): `pnpm --filter <pkg> test`, `pnpm --filter <pkg> typecheck`. Package names: `@cadre/protocol`, `@cadre/adapter`, `cadred`, `cadre` (cli), `@cadre/client`.
- Commit style (CLAUDE.md): Conventional Commits, scope from DESIGN.md component names (`protocol`, `adapter`, `cadred`, `cli`, `desktop`). No AI co-author trailer. Commit directly to `main`.

---

## Milestone A — Protocol: session class

### Task A1: Add `SessionClass` and `class` field

**Files:**
- Modify: `packages/protocol/src/events.ts`
- Test: `packages/protocol/src/events.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `packages/protocol/src/events.test.ts`:

```ts
import { SessionClass } from "./events.js";

describe("SessionClass", () => {
  it("accepts the two classes and rejects others", () => {
    expect(SessionClass.safeParse("app-managed").success).toBe(true);
    expect(SessionClass.safeParse("human-started").success).toBe(true);
    expect(SessionClass.safeParse("nope").success).toBe(false);
  });
});

describe("SessionSummary.class", () => {
  it("defaults to app-managed when omitted", () => {
    const { SessionSummary } = require("./events.js");
    const parsed = SessionSummary.parse({
      sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "/x",
      status: "running", startedAt: "2026-06-08T10:00:00Z", lastSeq: -1,
    });
    expect(parsed.class).toBe("app-managed");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol test`
Expected: FAIL — `SessionClass` is not exported.

- [ ] **Step 3: Implement**

In `packages/protocol/src/events.ts`, after `SessionStatus` (line ~28) add:

```ts
export const SessionClass = z.enum(["app-managed", "human-started"]);
export type SessionClass = z.infer<typeof SessionClass>;
```

In the `SessionSummary` object, add a `class` field (default keeps every existing producer valid):

```ts
export const SessionSummary = z.object({
  sessionId: SessionId,
  machineId: MachineId,
  vendor: Vendor,
  cwd: z.string(),
  status: SessionStatus,
  startedAt: Timestamp,
  lastSeq: z.number().int(),
  class: SessionClass.default("app-managed"),
});
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/protocol test`
Expected: PASS.

- [ ] **Step 5: Typecheck the consumers**

Run: `pnpm --filter cadred typecheck`
Expected: FAIL in `manager.ts` — the literal `SessionSummary` object in `startSession` now lacks `class`. (Fixed in Task C1; this confirms the dependency.) If you want a green tree now, do Task C1 before committing.

- [ ] **Step 6: Commit**

```bash
git add packages/protocol/src/events.ts packages/protocol/src/events.test.ts
git commit -m "feat(protocol): add session class field (app-managed | human-started)

Distinguishes human-started read-only mirrors from app-managed
sessions. Defaults to app-managed so existing producers are
unaffected. See DESIGN.md §6, Phase 2 spec §3."
```

---

## Milestone B — Adapter: tailer + Claude tail adapter

### Task B1: `FileTailer` — incremental line tailing

**Files:**
- Create: `packages/adapter/src/mirror/tail.ts`
- Test: `packages/adapter/src/mirror/tail.test.ts`

Design: `poll()` does one read pass (deterministic for tests); `start()` schedules `poll()` on an interval; `stop()` halts and closes the line stream. Lines are exposed via `AsyncEventQueue<string>` (the repo's existing single-consumer queue).

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileTailer } from "./tail.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function tmpFile(name: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "cadre-tail-"));
  dirs.push(d);
  return join(d, name);
}
async function drain(tailer: FileTailer, n: number): Promise<string[]> {
  const out: string[] = [];
  for await (const line of tailer.lines) { out.push(line); if (out.length === n) break; }
  return out;
}

describe("FileTailer", () => {
  it("emits existing lines on the first poll (backfill)", async () => {
    const path = await tmpFile("a.jsonl");
    await writeFile(path, '{"n":1}\n{"n":2}\n');
    const tailer = new FileTailer(path);
    await tailer.poll();
    const lines = await drain(tailer, 2);
    expect(lines).toEqual(['{"n":1}', '{"n":2}']);
  });

  it("emits only newly appended complete lines on later polls", async () => {
    const path = await tmpFile("b.jsonl");
    await writeFile(path, '{"n":1}\n');
    const tailer = new FileTailer(path);
    await tailer.poll();
    await appendFile(path, '{"n":2}\n{"n":3}\n');
    await tailer.poll();
    const lines = await drain(tailer, 3);
    expect(lines).toEqual(['{"n":1}', '{"n":2}', '{"n":3}']);
  });

  it("buffers a partial line until its newline arrives", async () => {
    const path = await tmpFile("c.jsonl");
    await writeFile(path, '{"par');
    const tailer = new FileTailer(path);
    await tailer.poll(); // no complete line yet
    await appendFile(path, 'tial":true}\n');
    await tailer.poll();
    const lines = await drain(tailer, 1);
    expect(lines).toEqual(['{"partial":true}']);
  });

  it("does not throw when the file does not exist yet", async () => {
    const path = await tmpFile("missing.jsonl");
    const tailer = new FileTailer(path);
    await expect(tailer.poll()).resolves.toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test tail`
Expected: FAIL — `./tail.js` not found.

- [ ] **Step 3: Implement**

`packages/adapter/src/mirror/tail.ts`:

```ts
import { open } from "node:fs/promises";
import { AsyncEventQueue } from "../internal/queue.js";

export interface FileTailerOptions {
  /** Interval for the background poll loop in start(). Default 250ms. */
  pollMs?: number;
}

/** Tails a growing newline-delimited file. poll() reads any bytes appended
 * since the last call and pushes each complete line; partial trailing text is
 * buffered until its newline arrives. start()/stop() drive poll() on a timer.
 * Uses native fs (no chokidar) because it watches one known file. */
export class FileTailer {
  readonly lines = new AsyncEventQueue<string>();
  private offset = 0;
  private partial = "";
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(private readonly path: string, private readonly opts: FileTailerOptions = {}) {}

  async poll(): Promise<void> {
    if (this.stopped) return;
    let handle;
    try {
      handle = await open(this.path, "r");
    } catch {
      return; // file may not exist yet; try again next poll
    }
    try {
      const { size } = await handle.stat();
      if (size < this.offset) { this.offset = 0; this.partial = ""; } // truncation / rotation
      if (size > this.offset) {
        const buf = Buffer.alloc(size - this.offset);
        await handle.read(buf, 0, buf.length, this.offset);
        this.offset = size;
        this.partial += buf.toString("utf8");
        const parts = this.partial.split("\n");
        this.partial = parts.pop() ?? "";
        for (const line of parts) {
          const trimmed = line.replace(/\r$/, "");
          if (trimmed.length > 0) this.lines.push(trimmed);
        }
      }
    } finally {
      await handle.close();
    }
  }

  start(): void {
    const interval = this.opts.pollMs ?? 250;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), interval);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.lines.close();
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/adapter test tail`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/mirror/tail.ts packages/adapter/src/mirror/tail.test.ts
git commit -m "feat(adapter): add FileTailer for incremental JSONL tailing

Polls a growing file, emitting complete appended lines and buffering
partial trailing text. Foundation for human-started session mirroring.
See Phase 2 spec §4."
```

### Task B2: `locateClaude` — session metadata from a transcript path

**Files:**
- Create: `packages/adapter/src/claude-tail/locate.ts`
- Test: `packages/adapter/src/claude-tail/locate.test.ts`

Claude stores transcripts at `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`. The `sessionId` is the filename stem (and is the value passed to `--resume`). The directory encoding is lossy, so `cwd` is read from the first transcript line's `cwd` field.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locateClaude } from "./locate.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

describe("locateClaude", () => {
  it("reads sessionId from the filename and cwd from the first line", async () => {
    const d = await mkdtemp(join(tmpdir(), "cadre-loc-"));
    dirs.push(d);
    const path = join(d, "abc-123.jsonl");
    await writeFile(path, JSON.stringify({ type: "user", cwd: "/home/me/proj", sessionId: "abc-123" }) + "\n");
    const meta = await locateClaude(path);
    expect(meta).toEqual({ vendor: "claude", sessionId: "abc-123", resumeId: "abc-123", cwd: "/home/me/proj" });
  });

  it("returns null when the file has no parseable first line", async () => {
    const d = await mkdtemp(join(tmpdir(), "cadre-loc-"));
    dirs.push(d);
    const path = join(d, "empty.jsonl");
    await writeFile(path, "");
    expect(await locateClaude(path)).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test locate`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

`packages/adapter/src/claude-tail/locate.ts`:

```ts
import { open } from "node:fs/promises";
import { basename } from "node:path";

export interface MirrorLocation {
  vendor: "claude";
  sessionId: string;
  resumeId: string;
  cwd: string;
}

/** Derive mirror metadata from a Claude transcript file path. sessionId is the
 * filename stem (also the --resume id); cwd is read from the first JSON line. */
export async function locateClaude(path: string): Promise<MirrorLocation | null> {
  const sessionId = basename(path).replace(/\.jsonl$/, "");
  const first = await firstLine(path);
  if (!first) return null;
  let cwd: unknown;
  try {
    cwd = (JSON.parse(first) as { cwd?: unknown }).cwd;
  } catch {
    return null;
  }
  if (typeof cwd !== "string" || cwd.length === 0) return null;
  return { vendor: "claude", sessionId, resumeId: sessionId, cwd };
}

async function firstLine(path: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead === 0) return null;
    const text = buf.toString("utf8", 0, bytesRead);
    const nl = text.indexOf("\n");
    const line = (nl === -1 ? text : text.slice(0, nl)).trim();
    return line.length > 0 ? line : null;
  } finally {
    await handle.close();
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/adapter test locate`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/claude-tail/locate.ts packages/adapter/src/claude-tail/locate.test.ts
git commit -m "feat(adapter): locate Claude mirror metadata from transcript path

Extracts sessionId (filename stem, = --resume id) and cwd (first
transcript line) for human-started Claude sessions. See spec §4."
```

### Task B3: `ClaudeTailAdapter` — read-only mirrored session

**Files:**
- Create: `packages/adapter/src/claude-tail/adapter.ts`
- Test: `packages/adapter/src/claude-tail/adapter.test.ts`
- Modify: `packages/adapter/src/index.ts`

Reuses `normalizeClaude` for transcript lines whose shape matches SDK messages (`assistant`/`user`/`system`/`result`); anything else falls back to a `transcript_line` event. `send`/`respondPermission` reject with `ReadOnlySessionError`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeTailAdapter, ReadOnlySessionError } from "./adapter.js";
import type { NormalizedEvent } from "../types.js";

async function tmpFile(content: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "cadre-ctail-"));
  const path = join(d, "sess.jsonl");
  await writeFile(path, content);
  return path;
}
async function take(events: AsyncIterable<NormalizedEvent>, n: number): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const e of events) { out.push(e); if (out.length === n) break; }
  return out;
}

describe("ClaudeTailAdapter", () => {
  it("normalizes recognized transcript lines into real event kinds", async () => {
    const path = await tmpFile(
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }) + "\n",
    );
    const session = await new ClaudeTailAdapter().start({ cwd: "/x", args: { transcriptPath: path, pollMs: 10 } });
    const [ev] = await take(session.events, 1);
    expect(ev).toEqual({ kind: "assistant_text", data: { text: "hi" } });
    await session.stop();
  });

  it("falls back to transcript_line for unrecognized lines", async () => {
    const path = await tmpFile(JSON.stringify({ type: "summary", summary: "x" }) + "\n");
    const session = await new ClaudeTailAdapter().start({ cwd: "/x", args: { transcriptPath: path, pollMs: 10 } });
    const [ev] = await take(session.events, 1);
    expect(ev.kind).toBe("transcript_line");
    await session.stop();
  });

  it("rejects writes (read-only)", async () => {
    const path = await tmpFile("");
    const session = await new ClaudeTailAdapter().start({ cwd: "/x", args: { transcriptPath: path, pollMs: 10 } });
    await expect(session.send("hello")).rejects.toBeInstanceOf(ReadOnlySessionError);
    await expect(session.respondPermission("r", "allow", "once")).rejects.toBeInstanceOf(ReadOnlySessionError);
    await session.stop();
  });

  it("declares interactiveApprovals: false", () => {
    expect(new ClaudeTailAdapter().capabilities.interactiveApprovals).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/adapter test claude-tail`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

`packages/adapter/src/claude-tail/adapter.ts`:

```ts
import { AsyncEventQueue } from "../internal/queue.js";
import { normalizeClaude } from "../claude/normalize.js";
import { FileTailer } from "../mirror/tail.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

export class ReadOnlySessionError extends Error {
  constructor() {
    super("session is read-only (human-started mirror); use takeover to gain write access");
    this.name = "ReadOnlySessionError";
  }
}

/** Read-only adapter: mirrors a Claude transcript file. opts.args.transcriptPath
 * is required; opts.args.pollMs overrides the tail interval (tests use a small
 * value). send/respondPermission reject. */
export class ClaudeTailAdapter implements AgentAdapter {
  readonly id = "claude-tail";
  readonly vendor = "claude" as const;
  readonly capabilities = { interactiveApprovals: false };

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const transcriptPath = String(opts.args?.transcriptPath ?? "");
    if (!transcriptPath) throw new Error("claude-tail requires args.transcriptPath");
    const pollMs = typeof opts.args?.pollMs === "number" ? opts.args.pollMs : undefined;
    const tailer = new FileTailer(transcriptPath, pollMs !== undefined ? { pollMs } : {});
    const events = new AsyncEventQueue<NormalizedEvent>();

    void (async () => {
      for await (const line of tailer.lines) {
        for (const ev of normalizeLine(line)) events.push(ev);
      }
      events.close();
    })();
    tailer.start();

    return {
      events,
      async send() { throw new ReadOnlySessionError(); },
      async respondPermission() { throw new ReadOnlySessionError(); },
      async stop() { tailer.stop(); events.close(); },
    };
  }
}

function normalizeLine(line: string): NormalizedEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [{ kind: "transcript_line", data: { raw: line } }];
  }
  const events = normalizeClaude(parsed);
  return events.length > 0 ? events : [{ kind: "transcript_line", data: { raw: line, parsed } }];
}
```

- [ ] **Step 4: Add exports**

In `packages/adapter/src/index.ts`, add:

```ts
export { FileTailer } from "./mirror/tail.js";
export { ClaudeTailAdapter, ReadOnlySessionError } from "./claude-tail/adapter.js";
export { locateClaude } from "./claude-tail/locate.js";
export type { MirrorLocation } from "./claude-tail/locate.js";
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `pnpm --filter @cadre/adapter test claude-tail`
Expected: PASS (4 tests).
Run: `pnpm --filter @cadre/adapter typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/adapter/src/claude-tail packages/adapter/src/index.ts
git commit -m "feat(adapter): add read-only ClaudeTailAdapter for human-started sessions

Mirrors a Claude transcript file as a read-only AgentSession, reusing
normalizeClaude with a transcript_line fallback. Writes reject. See spec §4."
```

---

## Milestone C — Daemon: adopt, read-only guard, discovery

### Task C1: Set `class` on spawned sessions + read-only guard

**Files:**
- Modify: `packages/daemon/src/manager.ts`
- Test: `packages/daemon/src/manager.mirror.test.ts` (new)

- [ ] **Step 1: Write the failing test**

`packages/daemon/src/manager.mirror.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import type { AgentSession, NormalizedEvent } from "@cadre/adapter";
import { AsyncEventQueue } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function readOnlyAgent(): AgentSession {
  const queue = new AsyncEventQueue<NormalizedEvent>();
  return {
    events: queue,
    async send() { throw new Error("read-only"); },
    async respondPermission() { throw new Error("read-only"); },
    async stop() { queue.close(); },
  };
}

describe("SessionManager mirror adoption + read-only guard", () => {
  it("adopt() registers a human-started session and emits created lifecycle", async () => {
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.adopt({ sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent() });
    await flush();

    const created = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
        e.type === "session.lifecycle" && e.change === "created",
    );
    expect(created?.summary.class).toBe("human-started");
  });

  it("rejects session.input on a human-started session with an error event", async () => {
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.adopt({ sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent() });
    await flush();

    mgr.handle({ type: "session.input", sessionId: "m-1", userId: "u", text: "hi", clientMsgId: "c1" });
    const err = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
        e.type === "session.event" && e.event.kind === "error",
    );
    expect(err?.event.data).toMatchObject({ message: expect.stringContaining("read-only") });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred test mirror`
Expected: FAIL — `mgr.adopt` is not a function.

- [ ] **Step 3: Implement**

In `packages/daemon/src/manager.ts`:

(a) Import `SessionClass`:
```ts
import type { ClientCommandMsg, DaemonEventMsg, SessionClass, SessionSummary, Vendor } from "@cadre/protocol";
import type { AgentAdapter, AgentSession } from "@cadre/adapter";
```

(b) In `startSession`, set `class: "app-managed"` on the summary literal (fixes the Task A1 typecheck break):
```ts
      const summary: SessionSummary = {
        sessionId,
        machineId: command.machineId,
        vendor: command.vendor,
        cwd: command.cwd,
        status: "running",
        startedAt: this.now(),
        lastSeq: -1,
        class: "app-managed",
      };
```

(c) Extract the shared registration tail of `startSession` into a helper and add `adopt()` + `markStatus()`. Replace the body of `startSession` from `const session = new Session(...)` onward with a call to `register`, and add:

```ts
  /** Register an externally-created AgentSession (e.g. a read-only mirror) under
   * a caller-supplied sessionId. Reuses the full Session pipeline. */
  adopt(params: {
    sessionId: string;
    machineId: string;
    vendor: Vendor;
    cwd: string;
    agent: AgentSession;
    sessionClass?: SessionClass;
  }): void {
    if (this.sessions.has(params.sessionId)) return;
    const summary: SessionSummary = {
      sessionId: params.sessionId,
      machineId: params.machineId,
      vendor: params.vendor,
      cwd: params.cwd,
      status: "running",
      startedAt: this.now(),
      lastSeq: -1,
      class: params.sessionClass ?? "human-started",
    };
    this.register(params.sessionId, summary, params.agent);
  }

  /** Update a session's status and broadcast a lifecycle change. Used by
   * discovery to flip mirrors between running and ended on idle. */
  markStatus(sessionId: string, status: "running" | "ended" | "error"): void {
    const s = this.summaries.get(sessionId);
    if (!s || s.status === status) return;
    s.status = status;
    const change = status === "running" ? "created" : status;
    this.emit({ type: "session.lifecycle", sessionId, change, summary: { ...s } });
  }

  private register(sessionId: string, summary: SessionSummary, agentSession: AgentSession): void {
    this.summaries.set(sessionId, summary);
    const session = new Session(
      sessionId,
      agentSession,
      (e) => {
        if (e.type === "session.event" && e.sessionId === sessionId) summary.lastSeq = e.seq;
        this.emit(e);
      },
      this.now,
      {
        onClose: (id, status) => {
          const s = this.summaries.get(id);
          if (s) {
            s.status = status;
            this.emit({ type: "session.lifecycle", sessionId: id, change: status, summary: { ...s } });
          }
        },
      },
    );
    this.sessions.set(sessionId, session);
    this.emit({ type: "session.lifecycle", sessionId, change: "created", summary: { ...summary } });
    session.begin();
  }
```

And rewrite `startSession`'s tail to use it:
```ts
  private async startSession(
    sessionId: string,
    adapter: AgentAdapter,
    command: Extract<ClientCommandMsg, { type: "session.spawn" }>,
  ): Promise<void> {
    try {
      const agentSession = await adapter.start({ cwd: command.cwd, args: command.args });
      const summary: SessionSummary = {
        sessionId,
        machineId: command.machineId,
        vendor: command.vendor,
        cwd: command.cwd,
        status: "running",
        startedAt: this.now(),
        lastSeq: -1,
        class: "app-managed",
      };
      this.register(sessionId, summary, agentSession);
    } catch (err) {
      this.emitError(sessionId, err instanceof Error ? err.message : String(err));
    }
  }
```

(d) Add the read-only guard in `input()` and `decision()`:
```ts
  private input(command: Extract<ClientCommandMsg, { type: "session.input" }>): void {
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    if (this.summaries.get(command.sessionId)?.class === "human-started") {
      this.emitError(command.sessionId, "session is read-only (human-started); use takeover");
      return;
    }
    void session.send(command.text);
  }

  private decision(command: Extract<ClientCommandMsg, { type: "permission.decision" }>): void {
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    if (this.summaries.get(command.sessionId)?.class === "human-started") {
      this.emitError(command.sessionId, "session is read-only (human-started); use takeover");
      return;
    }
    void session.respondPermission(command.requestId, command.decision, command.scope);
  }
```

- [ ] **Step 4: Run tests**

Run: `pnpm --filter cadred test`
Expected: PASS (new mirror tests + all existing manager/session tests still green).
Run: `pnpm --filter cadred typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/manager.ts packages/daemon/src/manager.mirror.test.ts
git commit -m "feat(cadred): adopt read-only mirrors and guard writes

SessionManager.adopt() registers an externally-created AgentSession as
a human-started session through the existing pipeline; markStatus()
flips running/ended; session.input/permission.decision are rejected on
human-started sessions. See spec §3, §5."
```

### Task C2: `MirrorDiscovery` — scan, adopt, idle→ended

**Files:**
- Create: `packages/daemon/src/mirror-discovery.ts`
- Test: `packages/daemon/src/mirror-discovery.test.ts`
- Modify: `packages/daemon/src/index.ts`, `packages/daemon/package.json`

Design for testability: `scanOnce()` does a single deterministic scan+adopt pass; `checkIdle(nowMs)` flips stale mirrors to `ended`; `start()`/`stop()` add a `chokidar` watcher + interval that call those methods. Tests drive `scanOnce()`/`checkIdle()` directly against a temp root (no chokidar timing).

- [ ] **Step 1: Add the dependency**

In `packages/daemon/package.json`, add to `dependencies`:
```json
    "chokidar": "^3.6.0"
```
Run: `pnpm install`
Expected: chokidar resolved for `cadred`.

- [ ] **Step 2: Write the failing test**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, appendFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { MirrorDiscovery } from "./mirror-discovery.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

async function tmpRoot(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "cadre-disc-"));
  dirs.push(d);
  return d;
}
async function writeTranscript(root: string, sessionId: string, cwd: string): Promise<string> {
  const projDir = join(root, "encoded-cwd");
  await mkdir(projDir, { recursive: true });
  const path = join(projDir, `${sessionId}.jsonl`);
  await writeFile(path, JSON.stringify({ type: "user", cwd, sessionId }) + "\n");
  return path;
}

function makeManager() {
  const events: DaemonEventMsg[] = [];
  const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });
  mgr.onEvent((e) => events.push(e));
  return { mgr, events };
}

describe("MirrorDiscovery", () => {
  it("adopts a fresh transcript as a human-started session", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "abc-1", "/home/me/proj");
    const { mgr, events } = makeManager();
    const disc = new MirrorDiscovery({ manager: mgr, roots: [root], machineId: "local", nowMs: () => 1000, pollMs: 5 });
    await disc.scanOnce();
    await flush();

    const created = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
        e.type === "session.lifecycle" && e.change === "created",
    );
    expect(created?.summary).toMatchObject({ class: "human-started", vendor: "claude", cwd: "/home/me/proj" });
    await disc.stop();
  });

  it("ignores transcripts older than the freshness window", async () => {
    const root = await tmpRoot();
    const path = await writeTranscript(root, "old-1", "/x");
    const old = new Date(Date.now() - 1000 * 60 * 60 * 48);
    await utimes(path, old, old);
    const { mgr, events } = makeManager();
    const disc = new MirrorDiscovery({
      manager: mgr, roots: [root], machineId: "local",
      freshnessMs: 1000 * 60 * 60 * 24, nowMs: () => Date.now(), pollMs: 5,
    });
    await disc.scanOnce();
    await flush();
    expect(events.some((e) => e.type === "session.lifecycle")).toBe(false);
    await disc.stop();
  });

  it("flips a mirror to ended after the idle window with no growth", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "idle-1", "/x");
    const { mgr, events } = makeManager();
    let clock = 1000;
    const disc = new MirrorDiscovery({
      manager: mgr, roots: [root], machineId: "local",
      idleMs: 500, nowMs: () => clock, pollMs: 5,
    });
    await disc.scanOnce();
    await flush();
    clock = 2000; // advance past idleMs since last activity
    disc.checkIdle();
    const ended = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
        e.type === "session.lifecycle" && e.change === "ended",
    );
    expect(ended).toBeTruthy();
    await disc.stop();
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm --filter cadred test mirror-discovery`
Expected: FAIL — module not found.

- [ ] **Step 4: Implement**

`packages/daemon/src/mirror-discovery.ts`:

```ts
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { ClaudeTailAdapter, locateClaude } from "@cadre/adapter";
import type { SessionManager } from "./manager.js";

const DAY_MS = 1000 * 60 * 60 * 24;

export interface MirrorDiscoveryOptions {
  manager: SessionManager;
  /** Directories to scan recursively for *.jsonl transcripts. */
  roots: string[];
  machineId: string;
  /** Only adopt transcripts modified within this window. Default 24h. */
  freshnessMs?: number;
  /** Flip a mirror to ended after this much idle time. Default 5m. */
  idleMs?: number;
  /** Tail poll interval handed to the tail adapter. Default 250ms. */
  pollMs?: number;
  /** Injectable clock (ms). Default Date.now. */
  nowMs?: () => number;
}

interface Tracked {
  sessionId: string;
  path: string;
  lastSize: number;
  lastActivityMs: number;
  status: "running" | "ended";
}

/** Discovers human-started Claude transcripts under the configured roots and
 * adopts each into the SessionManager as a read-only mirror. scanOnce() and
 * checkIdle() are deterministic and unit-tested directly; start()/stop() drive
 * them on a chokidar watcher + interval. See Phase 2 spec §5. */
export class MirrorDiscovery {
  private readonly tracked = new Map<string, Tracked>(); // keyed by file path
  private readonly tailAdapter = new ClaudeTailAdapter();
  private readonly freshnessMs: number;
  private readonly idleMs: number;
  private readonly pollMs: number;
  private readonly nowMs: () => number;
  private interval: ReturnType<typeof setInterval> | undefined;
  private watcher: { close(): Promise<void> } | undefined;

  constructor(private readonly opts: MirrorDiscoveryOptions) {
    this.freshnessMs = opts.freshnessMs ?? DAY_MS;
    this.idleMs = opts.idleMs ?? 1000 * 60 * 5;
    this.pollMs = opts.pollMs ?? 250;
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  /** One deterministic scan pass: adopt new fresh transcripts, refresh activity. */
  async scanOnce(): Promise<void> {
    const now = this.nowMs();
    for (const root of this.opts.roots) {
      for (const path of await this.findJsonl(root)) {
        const info = await safeStat(path);
        if (!info) continue;
        const existing = this.tracked.get(path);
        if (existing) {
          if (info.size > existing.lastSize) {
            existing.lastSize = info.size;
            existing.lastActivityMs = now;
            if (existing.status === "ended") {
              existing.status = "running";
              this.opts.manager.markStatus(existing.sessionId, "running");
            }
          }
          continue;
        }
        if (now - info.mtimeMs > this.freshnessMs) continue; // stale
        await this.adopt(path, info.size, now);
      }
    }
  }

  /** Flip mirrors with no growth within idleMs to ended. */
  checkIdle(): void {
    const now = this.nowMs();
    for (const t of this.tracked.values()) {
      if (t.status === "running" && now - t.lastActivityMs > this.idleMs) {
        t.status = "ended";
        this.opts.manager.markStatus(t.sessionId, "ended");
      }
    }
  }

  async start(): Promise<void> {
    await this.scanOnce();
    this.interval = setInterval(() => {
      void this.scanOnce();
      this.checkIdle();
    }, this.pollMs);
    // chokidar watch is additive; scanOnce already covers correctness.
    const { watch } = await import("chokidar");
    this.watcher = watch(this.opts.roots, { ignoreInitial: true, depth: 4 })
      .on("add", () => void this.scanOnce())
      .on("change", () => void this.scanOnce());
  }

  async stop(): Promise<void> {
    if (this.interval) clearInterval(this.interval);
    await this.watcher?.close();
  }

  private async adopt(path: string, size: number, now: number): Promise<void> {
    const loc = await locateClaude(path);
    if (!loc) return;
    if (this.tracked.has(path)) return;
    this.tracked.set(path, { sessionId: loc.sessionId, path, lastSize: size, lastActivityMs: now, status: "running" });
    const agent = await this.tailAdapter.start({ cwd: loc.cwd, args: { transcriptPath: path, pollMs: this.pollMs } });
    this.opts.manager.adopt({
      sessionId: loc.sessionId,
      machineId: this.opts.machineId,
      vendor: loc.vendor,
      cwd: loc.cwd,
      agent,
      sessionClass: "human-started",
    });
  }

  private async findJsonl(dir: string): Promise<string[]> {
    const out: string[] = [];
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...(await this.findJsonl(full)));
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
    return out;
  }
}

async function safeStat(path: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const s = await stat(path);
    return { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}
```

- [ ] **Step 5: Export it**

In `packages/daemon/src/index.ts`, add:
```ts
export { MirrorDiscovery } from "./mirror-discovery.js";
export type { MirrorDiscoveryOptions } from "./mirror-discovery.js";
```

- [ ] **Step 6: Run tests**

Run: `pnpm --filter cadred test mirror-discovery`
Expected: PASS (3 tests).
Run: `pnpm --filter cadred typecheck`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/daemon/src/mirror-discovery.ts packages/daemon/src/mirror-discovery.test.ts packages/daemon/src/index.ts packages/daemon/package.json pnpm-lock.yaml
git commit -m "feat(cadred): discover and mirror human-started Claude sessions

MirrorDiscovery scans transcript roots, adopts fresh sessions as
read-only mirrors, refreshes activity on growth, and flips idle
mirrors to ended. chokidar watches roots; scanOnce/checkIdle are
deterministic. See spec §5."
```

---

## Milestone D — Wiring + client read-only UI

### Task D1: Wire discovery into the daemon (opt-in)

**Files:**
- Modify: `packages/cli/src/host.ts`, `packages/cli/src/daemon.ts`
- Test: `packages/cli/src/host.test.ts`

Discovery must NOT scan the real home directory during tests. Gate it behind an explicit option; `cadre up` enables it with the real Claude root.

- [ ] **Step 1: Write the failing test**

Add to `packages/cli/src/host.test.ts`:

```ts
import { homedir } from "node:os";
import { join } from "node:path";
import { claudeProjectsRoot } from "./host.js";

describe("claudeProjectsRoot", () => {
  it("points at ~/.claude/projects", () => {
    expect(claudeProjectsRoot()).toBe(join(homedir(), ".claude", "projects"));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadre test host`
Expected: FAIL — `claudeProjectsRoot` not exported.

- [ ] **Step 3: Implement**

Rewrite `packages/cli/src/host.ts`:

```ts
import { homedir } from "node:os";
import { join } from "node:path";
import { AdapterRegistry, SessionManager, MirrorDiscovery } from "cadred";
import { ClaudeAdapter, CodexSdkAdapter, CodexAppServerAdapter } from "@cadre/adapter";

export function createAdapterRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(new ClaudeAdapter());
  registry.register(new CodexSdkAdapter());
  registry.register(new CodexAppServerAdapter());
  return registry;
}

export function claudeProjectsRoot(): string {
  return join(homedir(), ".claude", "projects");
}

export interface SessionHostOptions {
  /** Enable read-only mirroring of human-started sessions. Off by default so
   * tests do not scan the real home directory. */
  mirror?: boolean;
  machineId?: string;
}

export interface SessionHostHandle {
  manager: SessionManager;
  discovery?: MirrorDiscovery;
}

export function createSessionHost(options: SessionHostOptions = {}): SessionManager {
  return createSessionHostHandle(options).manager;
}

export function createSessionHostHandle(options: SessionHostOptions = {}): SessionHostHandle {
  const manager = new SessionManager({ registry: createAdapterRegistry() });
  if (!options.mirror) return { manager };
  const discovery = new MirrorDiscovery({
    manager,
    roots: [claudeProjectsRoot()],
    machineId: options.machineId ?? "local",
  });
  return { manager, discovery };
}
```

- [ ] **Step 4: Start discovery from the daemon**

In `packages/cli/src/daemon.ts`, start discovery if present. Update `startDaemon`:

```ts
import { TransportServer, type SessionHost } from "@cadre/transport";
import { createSessionHostHandle } from "./host.js";
import type { MirrorDiscovery } from "cadred";

export interface DaemonHandle {
  port: number;
  stop(): Promise<void>;
}

export async function startDaemon(
  options: { port?: number; host?: SessionHost; mirror?: boolean } = {},
): Promise<DaemonHandle> {
  let discovery: MirrorDiscovery | undefined;
  let host: SessionHost;
  if (options.host) {
    host = options.host;
  } else {
    const handle = createSessionHostHandle({ mirror: options.mirror });
    host = handle.manager;
    discovery = handle.discovery;
  }
  const server = new TransportServer(host, { port: options.port ?? 7878 });
  await server.start();
  await discovery?.start();
  return {
    port: server.port,
    stop: async () => {
      await discovery?.stop();
      await server.stop();
    },
  };
}
```

Then find the `cadre up` command (the CLI entry that calls `startDaemon`) and pass `mirror: true`. Locate it: `grep -rn "startDaemon" packages/cli/src`. In that call site, change to `startDaemon({ port, mirror: true })`.

- [ ] **Step 5: Run tests**

Run: `pnpm --filter cadre test`
Expected: PASS (host test + existing daemon/e2e tests still green — they call `startDaemon` without `mirror`, so no scanning).
Run: `pnpm --filter cadre typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/cli/src/host.ts packages/cli/src/daemon.ts packages/cli/src/host.test.ts
git commit -m "feat(cli): start read-only mirror discovery in cadre up

createSessionHostHandle wires MirrorDiscovery over ~/.claude/projects;
startDaemon starts/stops it. Gated behind mirror:true so tests never
scan the real home directory. See spec §5."
```

### Task D2: Client — read-only badge + disabled composer

**Files:**
- Modify: `packages/client/src/components/MessageInput.tsx`, `packages/client/src/components/SessionSidebar.tsx`
- Test: `packages/client/src/components/components.test.tsx`

First read both components to match their existing props/store access patterns (the store exposes the selected session's `SessionSummary`, which now carries `class`).

- [ ] **Step 1: Inspect the components**

Run: read `packages/client/src/components/MessageInput.tsx` and `SessionSidebar.tsx` and `packages/client/src/store/store.ts` to find how the active `SessionSummary` is selected and how `class` reaches the component.

- [ ] **Step 2: Write the failing test**

Add to `packages/client/src/components/components.test.tsx` (adapt rendering/setup to the file's existing harness; this shows intent):

```ts
import { render, screen } from "@testing-library/react";
import { MessageInput } from "./MessageInput.js";

it("disables the composer for human-started sessions", () => {
  render(<MessageInput sessionClass="human-started" onSend={() => {}} />);
  const box = screen.getByRole("textbox");
  expect(box).toBeDisabled();
  expect(screen.getByText(/read-only/i)).toBeInTheDocument();
});

it("enables the composer for app-managed sessions", () => {
  render(<MessageInput sessionClass="app-managed" onSend={() => {}} />);
  expect(screen.getByRole("textbox")).not.toBeDisabled();
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm --filter @cadre/client test components`
Expected: FAIL — `MessageInput` does not accept/use `sessionClass`.

- [ ] **Step 4: Implement**

In `MessageInput.tsx`, accept a `sessionClass` prop (or read the active summary's `class` from the store, matching the existing pattern). When `sessionClass === "human-started"`: set the textarea `disabled`, swap the send button for a read-only note ("Read-only — started in a terminal"). Keep existing styling/classes.

In `SessionSidebar.tsx`, render a small "read-only" badge next to sessions whose `summary.class === "human-started"`, beside the existing status indicator.

- [ ] **Step 5: Run tests**

Run: `pnpm --filter @cadre/client test components`
Expected: PASS.
Run: `pnpm --filter @cadre/client typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/client/src/components/MessageInput.tsx packages/client/src/components/SessionSidebar.tsx packages/client/src/components/components.test.tsx
git commit -m "feat(desktop): show human-started sessions as read-only

Disables the composer and shows a read-only note for human-started
mirrors; adds a read-only badge in the session sidebar. See spec §8."
```

---

## Milestone E — End-to-end

### Task E1: Daemon-level mirror e2e

**Files:**
- Create: `packages/daemon/src/mirror.e2e.test.ts`

Proves the full local loop: a transcript file on disk → discovery → adopt → `session.lifecycle{created, class:"human-started"}` → `session.attach` replays the mirrored events → `session.input` is rejected.

- [ ] **Step 1: Write the test**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { MirrorDiscovery } from "./mirror-discovery.js";

const flush = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

describe("human-started mirror e2e", () => {
  it("discovers, mirrors, replays, and rejects writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadre-e2e-"));
    dirs.push(root);
    const projDir = join(root, "proj");
    await mkdir(projDir, { recursive: true });
    const path = join(projDir, "sess-9.jsonl");
    await writeFile(
      path,
      JSON.stringify({ type: "user", cwd: "/home/me/proj", sessionId: "sess-9" }) + "\n" +
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } }) + "\n",
    );

    const events: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });
    mgr.onEvent((e) => events.push(e));
    const disc = new MirrorDiscovery({ manager: mgr, roots: [root], machineId: "local", pollMs: 10 });
    await disc.scanOnce();
    await flush();

    const created = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
        e.type === "session.lifecycle" && e.change === "created",
    );
    expect(created?.summary).toMatchObject({ sessionId: "sess-9", class: "human-started", cwd: "/home/me/proj" });

    // attach replays the mirrored assistant_text
    const replays: DaemonEventMsg[] = [];
    mgr.handle({ type: "session.attach", sessionId: "sess-9", fromSeq: 0 }, { reply: (e) => replays.push(e) });
    const kinds = replays
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.event" }> => e.type === "session.event")
      .map((e) => e.event.kind);
    expect(kinds).toContain("assistant_text");

    // writes rejected
    events.length = 0;
    mgr.handle({ type: "session.input", sessionId: "sess-9", userId: "u", text: "hi", clientMsgId: "c" });
    const err = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
        e.type === "session.event" && e.event.kind === "error",
    );
    expect(err?.event.data).toMatchObject({ message: expect.stringContaining("read-only") });

    await disc.stop();
  });
});
```

- [ ] **Step 2: Run the test**

Run: `pnpm --filter cadred test mirror.e2e`
Expected: PASS.

- [ ] **Step 3: Full suite + typecheck across touched packages**

Run: `pnpm --filter @cadre/protocol --filter @cadre/adapter --filter cadred --filter cadre --filter @cadre/client test`
Run: `pnpm --filter @cadre/protocol --filter @cadre/adapter --filter cadred --filter cadre --filter @cadre/client typecheck`
Expected: all PASS.

- [ ] **Step 4: Commit**

```bash
git add packages/daemon/src/mirror.e2e.test.ts
git commit -m "test(cadred): e2e for human-started mirror loop

Transcript file -> discovery -> adopt -> created lifecycle -> attach
replay -> read-only write rejection. See spec §9."
```

---

## Self-Review

- **Spec coverage:** §3 protocol (A1 class field; write-rejection in C1) ✓; §4 tail adapters — Claude only this plan (B1 tailer, B2 locate, B3 adapter; Codex is Plan 3) ✓; §5 discovery (C2, wiring D1) ✓; §8 client UI read-only (D2) ✓; §9 testing (unit per task + E1 e2e) ✓. **§6 take-over and §7 Codex are explicitly out of this plan** → Plans 2 and 3.
- **Type consistency:** `MirrorLocation` fields (`vendor`/`sessionId`/`resumeId`/`cwd`) used identically in B2/C2; `SessionManager.adopt({sessionId, machineId, vendor, cwd, agent, sessionClass?})` defined in C1 and called in C2 with matching keys; `markStatus(sessionId, status)` defined C1, called C2; `class` field name consistent across protocol/manager/client.
- **Placeholders:** none — D2 intentionally requires reading the existing component files first (their exact JSX/store wiring isn't knowable from here), with the test/intent fully specified.
- **Known follow-ups for later plans:** `resumeId` is captured by `locateClaude` now but only *consumed* by take-over (Plan 2); the discovery `tracked` map already keys what Plan 2 needs for dedup.

---

## Next plans (outline — written after this one lands)

**Plan 2 — Take-over (spec §6):** add `session.takeover` command to `@cadre/protocol`; store mirror `{vendor, cwd, resumeId}` in the manager at adopt time; on takeover, resolve the real adapter and `start({ cwd, args: { resume: resumeId } })` (Claude already forwards `args` into SDK options — verify the option name is `resume`), register the new app-managed session, mark the mirror ended, and record the `resumeId` so `MirrorDiscovery` suppresses re-mirroring the resume target. Client: "Take over" button + idle-terminal warning.

**Plan 3 — Codex mirror (spec §4, §7):** derisk spike to locate Codex's on-disk transcript format + capture a fixture; `codex-tail/{locate,normalize,adapter}.ts` mirroring the Claude trio with a `transcript_line` fallback if the format is thin; teach `MirrorDiscovery` the Codex root + vendor dispatch; add Codex `thread/resume` support for take-over.

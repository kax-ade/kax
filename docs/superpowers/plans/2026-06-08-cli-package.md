# cadre CLI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the `cadre` CLI — the composition root (`cadre up` wires `SessionManager` + the three real adapters behind a `TransportServer`) and the thin client (`cadre spawn` connects, spawns, streams events to stdout, pipes stdin to input, answers permission prompts).

**Architecture:** Pure/testable units (`formatEvent`, `parseCliArgs`, `createAdapterRegistry`) sit under thin I/O wiring. `runSession` is the attach loop, taking an injected `TransportClient` + string streams + an `AsyncIterable<string>` of stdin lines so it's unit-testable; `startDaemon` wraps a `SessionHost` in a `TransportServer`. The `bin` entry wires real `process` streams + SIGINT. Deterministic tests use a `FakeAdapter`-backed host; real vendors are opt-in.

**Tech Stack:** TypeScript, `cadred` + `@cadre/transport` + `@cadre/adapter` + `@cadre/protocol` (workspace), Node `util.parseArgs` + `readline` (built-ins), tsup, Vitest, pnpm.

---

## File Structure

- `packages/cli/package.json` (**modify** stub), `tsconfig.json`, `tsup.config.ts`.
- `src/format.ts` — `formatEvent`.
- `src/host.ts` — `createAdapterRegistry` / `createSessionHost`.
- `src/daemon.ts` — `startDaemon`.
- `src/session-client.ts` — `runSession` (attach loop) + `PermissionPolicy`.
- `src/cli.ts` — `parseCliArgs` + `main` + `CliIo`.
- `src/bin.ts` — shebang entry over real `process` streams.
- `src/index.ts` — public exports.
- Tests co-located as `*.test.ts`.

> **Commit convention (CLAUDE.md):** Conventional Commits, scope `cli`. **Never** add a `Co-Authored-By: Claude` or `🤖 Generated with` trailer. Work on branch `main` (approved). Use absolute Windows paths with backslashes for all file ops. Intra-package imports use the `.js` extension (ESM `Bundler` resolution).

> **Shared test helpers** (paste where used):
> ```ts
> const flush = () => new Promise((r) => setTimeout(r, 10));
> async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
>   const start = Date.now();
>   while (!cond()) {
>     if (Date.now() - start > ms) throw new Error("waitFor timeout");
>     await new Promise((r) => setTimeout(r, 5));
>   }
> }
> ```

---

## Task 1: Package scaffold

**Files:**
- Modify: `packages/cli/package.json`
- Create: `packages/cli/tsconfig.json`, `packages/cli/tsup.config.ts`
- Create: `packages/cli/src/index.ts`
- Test: `packages/cli/src/deps.test.ts`

- [ ] **Step 1: Replace `packages/cli/package.json`**

```json
{
  "name": "cadre",
  "version": "0.0.0",
  "private": true,
  "description": "Thin CLI client and composition root for the cadre engine: cadre up (daemon) and cadre spawn (client). See DESIGN.md §4.5.",
  "license": "MIT",
  "type": "module",
  "bin": { "cadre": "./dist/bin.js" },
  "main": "./dist/index.js",
  "module": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
  "files": ["dist"],
  "scripts": {
    "build": "tsup",
    "test": "vitest run",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "cadred": "workspace:*",
    "@cadre/transport": "workspace:*",
    "@cadre/adapter": "workspace:*",
    "@cadre/protocol": "workspace:*"
  },
  "devDependencies": {
    "@types/node": "^22.0.0",
    "tsup": "^8.0.0",
    "typescript": "^5.4.0",
    "vitest": "^1.6.0"
  }
}
```

- [ ] **Step 2: Create `packages/cli/tsconfig.json`**

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist", "types": ["node"] },
  "include": ["src"]
}
```

- [ ] **Step 3: Create `packages/cli/tsup.config.ts`**

```ts
import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/bin.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
});
```

- [ ] **Step 4: Create `packages/cli/src/index.ts`**

```ts
// Public exports are added as modules land (see Task 7).
export {};
```

- [ ] **Step 5: Write the failing test** — `packages/cli/src/deps.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { SessionManager } from "cadred";
import { TransportServer } from "@cadre/transport";
import { FakeAdapter } from "@cadre/adapter";

describe("cli dependencies", () => {
  it("can import the workspace packages it composes", () => {
    expect(typeof SessionManager).toBe("function");
    expect(typeof TransportServer).toBe("function");
    expect(typeof FakeAdapter).toBe("function");
  });
});
```

- [ ] **Step 6: Install dependencies**

Run (repo root): `pnpm install`
Expected: resolves; the four `@cadre`/`cadred` workspace packages linked. If their `dist` is missing, run `pnpm -r build` once first.

- [ ] **Step 7: Run test, build, typecheck**

Run: `pnpm --filter cadre test && pnpm --filter cadre build && pnpm --filter cadre typecheck`
Expected: test PASS (1 test); `dist/index.js`, `dist/bin.js`, `dist/index.d.ts` emitted; typecheck exits 0.

- [ ] **Step 8: Commit**

```bash
git add packages/cli pnpm-lock.yaml
git commit -m "build(cli): scaffold cadre cli package"
```

---

## Task 2: Event formatting

**Files:**
- Create: `packages/cli/src/format.ts`
- Test: `packages/cli/src/format.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/cli/src/format.test.ts`

```ts
import { describe, it, expect } from "vitest";
import type { DaemonEventMsg } from "@cadre/protocol";
import { formatEvent } from "./format.js";

function ev(kind: string, data: unknown): DaemonEventMsg {
  return { type: "session.event", sessionId: "s", seq: 0, ts: "T", event: { kind: kind as never, data } };
}

describe("formatEvent", () => {
  it("renders each event kind to a line", () => {
    expect(formatEvent(ev("assistant_text", { text: "hello" }))).toBe("hello");
    expect(formatEvent(ev("tool_call", { name: "Bash" }))).toBe("⚙ Bash");
    expect(formatEvent(ev("tool_result", { toolCallId: "t-1" }))).toBe("✓ t-1");
    expect(formatEvent(ev("permission_request", { tool: "Bash" }))).toBe("? Bash");
    expect(formatEvent(ev("status", { phase: "spawned" }))).toBe("· spawned");
    expect(formatEvent(ev("error", { message: "boom" }))).toBe("✖ boom");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadre test`
Expected: FAIL — cannot resolve `./format.js`.

- [ ] **Step 3: Create `packages/cli/src/format.ts`**

```ts
import type { DaemonEventMsg } from "@cadre/protocol";

export function formatEvent(event: DaemonEventMsg): string {
  const { kind, data } = event.event;
  const d = (data ?? {}) as Record<string, unknown>;
  switch (kind) {
    case "assistant_text":
      return String(d.text ?? "");
    case "tool_call":
      return `⚙ ${String(d.name ?? "tool")}`;
    case "tool_result":
      return `✓ ${String(d.toolCallId ?? "")}`;
    case "permission_request":
      return `? ${String(d.tool ?? "permission")}`;
    case "status":
      return `· ${String(d.phase ?? "status")}`;
    case "error":
      return `✖ ${String(d.message ?? "error")}`;
    case "transcript_line":
      return String(d.text ?? "");
    default:
      return `· ${kind}`;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadre test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/format.ts packages/cli/src/format.test.ts
git commit -m "feat(cli): add event line formatter"
```

---

## Task 3: Composition root (adapter registry + host)

**Files:**
- Create: `packages/cli/src/host.ts`
- Test: `packages/cli/src/host.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/cli/src/host.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { createAdapterRegistry } from "./host.js";

describe("createAdapterRegistry", () => {
  it("registers the three real adapters with correct ids and capabilities", () => {
    const registry = createAdapterRegistry();
    expect(registry.resolve("claude")?.id).toBe("claude");
    expect(registry.resolve("claude")?.capabilities.interactiveApprovals).toBe(true);
    // vendor default for codex is the app-server adapter
    expect(registry.resolve("codex")?.id).toBe("codex-app-server");
    expect(registry.resolve("codex")?.capabilities.interactiveApprovals).toBe(true);
    // explicit id selects the sdk adapter (no interactive approvals)
    expect(registry.resolve("codex", "codex-sdk")?.id).toBe("codex-sdk");
    expect(registry.resolve("codex", "codex-sdk")?.capabilities.interactiveApprovals).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadre test`
Expected: FAIL — cannot resolve `./host.js`.

- [ ] **Step 3: Create `packages/cli/src/host.ts`**

```ts
import { AdapterRegistry, SessionManager } from "cadred";
import { ClaudeAdapter, CodexSdkAdapter, CodexAppServerAdapter } from "@cadre/adapter";

/** Registry with the three real adapters. Constructing them has no side effects (no session is started). */
export function createAdapterRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(new ClaudeAdapter());
  registry.register(new CodexSdkAdapter());
  registry.register(new CodexAppServerAdapter());
  return registry;
}

export function createSessionHost(): SessionManager {
  return new SessionManager({ registry: createAdapterRegistry() });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadre test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/host.ts packages/cli/src/host.test.ts
git commit -m "feat(cli): add composition root wiring real adapters"
```

---

## Task 4: Daemon bootstrap

**Files:**
- Create: `packages/cli/src/daemon.ts`
- Test: `packages/cli/src/daemon.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/cli/src/daemon.test.ts`

```ts
import { describe, it, expect } from "vitest";
import type { SessionHost } from "@cadre/transport";
import { startDaemon } from "./daemon.js";

const fakeHost: SessionHost = { handle() {}, onEvent() { return () => {}; } };

describe("startDaemon", () => {
  it("starts a transport server on an OS-assigned port and stops cleanly", async () => {
    const handle = await startDaemon({ port: 0, host: fakeHost });
    expect(handle.port).toBeGreaterThan(0);
    await handle.stop();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadre test`
Expected: FAIL — cannot resolve `./daemon.js`.

- [ ] **Step 3: Create `packages/cli/src/daemon.ts`**

```ts
import { TransportServer, type SessionHost } from "@cadre/transport";
import { createSessionHost } from "./host.js";

export interface DaemonHandle {
  port: number;
  stop(): Promise<void>;
}

export async function startDaemon(options: { port?: number; host?: SessionHost } = {}): Promise<DaemonHandle> {
  const host = options.host ?? createSessionHost();
  const server = new TransportServer(host, { port: options.port ?? 7878 });
  await server.start();
  return { port: server.port, stop: () => server.stop() };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadre test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/daemon.ts packages/cli/src/daemon.test.ts
git commit -m "feat(cli): add daemon bootstrap over the transport server"
```

---

## Task 5: Session client (attach loop)

**Files:**
- Create: `packages/cli/src/session-client.ts`
- Test: `packages/cli/src/session-client.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/cli/src/session-client.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { AsyncEventQueue } from "@cadre/adapter";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { TransportClient } from "@cadre/transport";
import { runSession } from "./session-client.js";

const flush = () => new Promise((r) => setTimeout(r, 10));

function fakeClient() {
  const sent: ClientCommandMsg[] = [];
  let handler: ((e: DaemonEventMsg) => void) | undefined;
  const client = {
    async connect() {},
    send(command: ClientCommandMsg) { sent.push(command); },
    onEvent(h: (e: DaemonEventMsg) => void) { handler = h; return () => { handler = undefined; }; },
    async close() {},
  } as unknown as TransportClient;
  return { client, sent, emit: (e: DaemonEventMsg) => handler?.(e) };
}

function spawned(sessionId: string): DaemonEventMsg {
  return { type: "session.event", sessionId, seq: 0, ts: "T", event: { kind: "status", data: { phase: "spawned" } } };
}
function text(sessionId: string, t: string): DaemonEventMsg {
  return { type: "session.event", sessionId, seq: 1, ts: "T", event: { kind: "assistant_text", data: { text: t } } };
}
function perm(sessionId: string, requestId: string): DaemonEventMsg {
  return { type: "session.event", sessionId, seq: 2, ts: "T", event: { kind: "permission_request", data: { requestId, tool: "Bash" } } };
}

describe("runSession", () => {
  it("sends spawn, captures sessionId, renders text, routes input", async () => {
    const { client, sent, emit } = fakeClient();
    const input = new AsyncEventQueue<string>();
    const out: string[] = [];
    const done = runSession({
      client, spawn: { vendor: "claude", cwd: ".", adapterId: "fake" },
      permissions: "allow", userId: "u", stdout: (l) => out.push(l), stderr: () => {}, input,
    });
    await flush();
    expect(sent[0]).toEqual({ type: "session.spawn", machineId: "cli", vendor: "claude", cwd: ".", args: { adapterId: "fake" } });

    emit(spawned("s-1"));
    emit(text("s-1", "hi"));
    await flush();
    expect(out).toContain("hi");

    input.push("hello");
    await flush();
    expect(sent.find((c) => c.type === "session.input")).toEqual({
      type: "session.input", sessionId: "s-1", userId: "u", text: "hello", clientMsgId: "u-0",
    });

    input.close();
    await done;
  });

  it("buffers input that arrives before the spawned status", async () => {
    const { client, sent, emit } = fakeClient();
    const input = new AsyncEventQueue<string>();
    const done = runSession({
      client, spawn: { vendor: "claude", cwd: "." }, permissions: "allow", userId: "u",
      stdout: () => {}, stderr: () => {}, input,
    });
    await flush();
    input.push("early");
    await flush();
    expect(sent.find((c) => c.type === "session.input")).toBeUndefined(); // buffered
    emit(spawned("s-9"));
    await flush();
    expect(sent.find((c) => c.type === "session.input")).toEqual({
      type: "session.input", sessionId: "s-9", userId: "u", text: "early", clientMsgId: "u-0",
    });
    input.close();
    await done;
  });

  it("auto-allows and auto-denies permission requests per policy", async () => {
    for (const policy of ["allow", "deny"] as const) {
      const { client, sent, emit } = fakeClient();
      const input = new AsyncEventQueue<string>();
      const done = runSession({
        client, spawn: { vendor: "claude", cwd: "." }, permissions: policy, userId: "u",
        stdout: () => {}, stderr: () => {}, input,
      });
      await flush();
      emit(spawned("s-1"));
      emit(perm("s-1", "r-1"));
      await flush();
      expect(sent.find((c) => c.type === "permission.decision")).toEqual({
        type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u", decision: policy, scope: "once",
      });
      input.close();
      await done;
    }
  });

  it("prompt policy consumes the next input line as the answer", async () => {
    const { client, sent, emit } = fakeClient();
    const input = new AsyncEventQueue<string>();
    const errs: string[] = [];
    const done = runSession({
      client, spawn: { vendor: "claude", cwd: "." }, permissions: "prompt", userId: "u",
      stdout: () => {}, stderr: (l) => errs.push(l), input,
    });
    await flush();
    emit(spawned("s-1"));
    emit(perm("s-1", "r-1"));
    await flush();
    expect(errs.some((l) => l.includes("approve?"))).toBe(true);
    input.push("y");
    await flush();
    expect(sent.find((c) => c.type === "permission.decision")).toEqual({
      type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u", decision: "allow", scope: "once",
    });
    // the "y" line was consumed as the answer, not sent as session input
    expect(sent.find((c) => c.type === "session.input")).toBeUndefined();
    input.close();
    await done;
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadre test`
Expected: FAIL — cannot resolve `./session-client.js`.

- [ ] **Step 3: Create `packages/cli/src/session-client.ts`**

```ts
import type { ClientCommandMsg, DaemonEventMsg, Vendor } from "@cadre/protocol";
import type { TransportClient } from "@cadre/transport";
import { formatEvent } from "./format.js";

export type PermissionPolicy = "allow" | "deny" | "prompt";

export interface RunSessionOptions {
  client: TransportClient;
  spawn: { vendor: Vendor; cwd: string; adapterId?: string };
  permissions: PermissionPolicy;
  userId: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  input: AsyncIterable<string>;
}

export async function runSession(options: RunSessionOptions): Promise<void> {
  const { client, spawn, permissions, userId, stdout, stderr, input } = options;

  let sessionId: string | undefined;
  let counter = 0;
  const buffered: string[] = [];
  let awaitingPromptAnswer: ((line: string) => void) | undefined;

  const sendInput = (text: string): void => {
    if (!sessionId) return;
    const command: ClientCommandMsg = {
      type: "session.input",
      sessionId,
      userId,
      text,
      clientMsgId: `${userId}-${counter++}`,
    };
    client.send(command);
  };

  const respond = (requestId: string, decision: "allow" | "deny"): void => {
    if (!sessionId) return;
    const command: ClientCommandMsg = {
      type: "permission.decision",
      sessionId,
      requestId,
      userId,
      decision,
      scope: "once",
    };
    client.send(command);
  };

  const unsubscribe = client.onEvent((event: DaemonEventMsg) => {
    if (event.type !== "session.event") return;
    const { kind, data } = event.event;
    const d = (data ?? {}) as Record<string, unknown>;

    if (kind === "status" && d.phase === "spawned") {
      sessionId = event.sessionId;
      for (const line of buffered) sendInput(line);
      buffered.length = 0;
      return;
    }
    if (kind === "permission_request") {
      const requestId = String(d.requestId ?? "");
      if (permissions === "allow") return respond(requestId, "allow");
      if (permissions === "deny") return respond(requestId, "deny");
      stderr(`${formatEvent(event)} — approve? [y/N]`);
      awaitingPromptAnswer = (line) => respond(requestId, /^y(es)?$/i.test(line.trim()) ? "allow" : "deny");
      return;
    }
    if (kind === "error") stderr(formatEvent(event));
    else stdout(formatEvent(event));
  });

  await client.connect();
  const spawnCommand: ClientCommandMsg = {
    type: "session.spawn",
    machineId: "cli",
    vendor: spawn.vendor,
    cwd: spawn.cwd,
    args: spawn.adapterId ? { adapterId: spawn.adapterId } : {},
  };
  client.send(spawnCommand);

  try {
    for await (const line of input) {
      if (awaitingPromptAnswer) {
        const answer = awaitingPromptAnswer;
        awaitingPromptAnswer = undefined;
        answer(line);
        continue;
      }
      if (!sessionId) {
        buffered.push(line);
        continue;
      }
      sendInput(line);
    }
  } finally {
    unsubscribe();
    await client.close();
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter cadre test`
Expected: PASS (all four `runSession` cases).

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/session-client.ts packages/cli/src/session-client.test.ts
git commit -m "feat(cli): add session attach loop with permission policy"
```

---

## Task 6: Arg parsing + main dispatch + bin

**Files:**
- Create: `packages/cli/src/cli.ts`
- Create: `packages/cli/src/bin.ts`
- Test: `packages/cli/src/cli.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/cli/src/cli.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { parseCliArgs, main, type CliIo } from "./cli.js";
import { AsyncEventQueue } from "@cadre/adapter";

describe("parseCliArgs", () => {
  it("parses up with default and explicit port", () => {
    expect(parseCliArgs(["up"])).toEqual({ cmd: "up", port: 7878 });
    expect(parseCliArgs(["up", "--port", "9000"])).toEqual({ cmd: "up", port: 9000 });
  });

  it("parses spawn with defaults and flags", () => {
    const parsed = parseCliArgs(["spawn", "--vendor", "codex", "--adapter", "codex-sdk", "--permissions", "allow", "--url", "ws://h:1"]);
    expect(parsed).toEqual({ cmd: "spawn", vendor: "codex", cwd: process.cwd(), adapterId: "codex-sdk", url: "ws://h:1", permissions: "allow" });
  });

  it("errors on missing/invalid vendor and unknown command", () => {
    expect(parseCliArgs(["spawn"]).cmd).toBe("error");
    expect(parseCliArgs(["spawn", "--vendor", "gemini"]).cmd).toBe("error");
    expect(parseCliArgs(["spawn", "--vendor", "claude", "--permissions", "maybe"]).cmd).toBe("error");
    expect(parseCliArgs(["frobnicate"]).cmd).toBe("error");
  });
});

describe("main", () => {
  it("returns exit code 2 and prints usage on a parse error", async () => {
    const errs: string[] = [];
    const io: CliIo = {
      stdout: () => {}, stderr: (l) => errs.push(l), input: new AsyncEventQueue<string>(),
      userId: "u", waitForShutdown: () => Promise.resolve(),
    };
    const code = await main(["nope"], io);
    expect(code).toBe(2);
    expect(errs.join("\n")).toMatch(/usage/i);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadre test`
Expected: FAIL — cannot resolve `./cli.js`.

- [ ] **Step 3: Create `packages/cli/src/cli.ts`**

```ts
import { parseArgs } from "node:util";
import type { Vendor } from "@cadre/protocol";
import { TransportClient } from "@cadre/transport";
import { startDaemon } from "./daemon.js";
import { runSession, type PermissionPolicy } from "./session-client.js";

export type ParsedCommand =
  | { cmd: "up"; port: number }
  | { cmd: "spawn"; vendor: Vendor; cwd: string; adapterId?: string; url: string; permissions: PermissionPolicy }
  | { cmd: "error"; message: string };

const USAGE = [
  "usage:",
  "  cadre up [--port <n>]",
  "  cadre spawn --vendor claude|codex [--adapter <id>] [--cwd <path>] [--url <ws-url>] [--permissions allow|deny|prompt]",
].join("\n");

export function parseCliArgs(argv: string[]): ParsedCommand {
  const [sub, ...rest] = argv;
  try {
    if (sub === "up") {
      const { values } = parseArgs({ args: rest, options: { port: { type: "string" } }, allowPositionals: false });
      return { cmd: "up", port: values.port ? Number(values.port) : 7878 };
    }
    if (sub === "spawn") {
      const { values } = parseArgs({
        args: rest,
        options: {
          vendor: { type: "string" },
          cwd: { type: "string" },
          adapter: { type: "string" },
          url: { type: "string" },
          permissions: { type: "string" },
        },
        allowPositionals: false,
      });
      if (values.vendor !== "claude" && values.vendor !== "codex") {
        return { cmd: "error", message: "--vendor must be claude or codex" };
      }
      const permissions = values.permissions ?? "prompt";
      if (permissions !== "allow" && permissions !== "deny" && permissions !== "prompt") {
        return { cmd: "error", message: "--permissions must be allow, deny, or prompt" };
      }
      return {
        cmd: "spawn",
        vendor: values.vendor,
        cwd: values.cwd ?? process.cwd(),
        adapterId: values.adapter,
        url: values.url ?? "ws://127.0.0.1:7878",
        permissions,
      };
    }
    return { cmd: "error", message: `unknown command: ${sub ?? "(none)"}` };
  } catch (err) {
    return { cmd: "error", message: err instanceof Error ? err.message : String(err) };
  }
}

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
  input: AsyncIterable<string>;
  userId: string;
  waitForShutdown(): Promise<void>;
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  const parsed = parseCliArgs(argv);

  if (parsed.cmd === "error") {
    io.stderr(parsed.message);
    io.stderr(USAGE);
    return 2;
  }

  if (parsed.cmd === "up") {
    const handle = await startDaemon({ port: parsed.port });
    io.stdout(`cadre daemon listening on ws://127.0.0.1:${handle.port}`);
    await io.waitForShutdown();
    await handle.stop();
    return 0;
  }

  const client = new TransportClient(parsed.url);
  try {
    await runSession({
      client,
      spawn: { vendor: parsed.vendor, cwd: parsed.cwd, adapterId: parsed.adapterId },
      permissions: parsed.permissions,
      userId: io.userId,
      stdout: io.stdout,
      stderr: io.stderr,
      input: io.input,
    });
    return 0;
  } catch (err) {
    io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
```

- [ ] **Step 4: Create `packages/cli/src/bin.ts`**

```ts
#!/usr/bin/env node
import os from "node:os";
import readline from "node:readline";
import { main, type CliIo } from "./cli.js";

async function* stdinLines(): AsyncIterable<string> {
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) yield line;
}

function waitForShutdown(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
  });
}

const io: CliIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  input: stdinLines(),
  userId: os.userInfo().username || "cli",
  waitForShutdown,
};

void main(process.argv.slice(2), io).then((code) => {
  process.exitCode = code;
});
```

- [ ] **Step 5: Run test, then typecheck**

Run: `pnpm --filter cadre test && pnpm --filter cadre typecheck`
Expected: tests PASS; typecheck exits 0 (`bin.ts` shebang is fine for tsc).

- [ ] **Step 6: Commit**

```bash
git add packages/cli/src/cli.ts packages/cli/src/bin.ts packages/cli/src/cli.test.ts
git commit -m "feat(cli): add arg parsing, command dispatch, and bin entry"
```

---

## Task 7: Public exports + end-to-end + verification

**Files:**
- Modify: `packages/cli/src/index.ts`
- Test: `packages/cli/src/e2e.test.ts`

- [ ] **Step 1: Replace `packages/cli/src/index.ts`**

```ts
export { formatEvent } from "./format.js";
export { createAdapterRegistry, createSessionHost } from "./host.js";
export { startDaemon, type DaemonHandle } from "./daemon.js";
export { runSession, type PermissionPolicy, type RunSessionOptions } from "./session-client.js";
export { parseCliArgs, main, type ParsedCommand, type CliIo } from "./cli.js";
```

- [ ] **Step 2: Write the failing test** — `packages/cli/src/e2e.test.ts`

```ts
import { describe, it, expect, afterEach } from "vitest";
import { AdapterRegistry, SessionManager } from "cadred";
import { FakeAdapter, AsyncEventQueue } from "@cadre/adapter";
import { TransportClient } from "@cadre/transport";
import { startDaemon, type DaemonHandle } from "./index.js";
import { runSession } from "./index.js";

async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

let daemon: DaemonHandle | undefined;
afterEach(async () => { await daemon?.stop(); daemon = undefined; });

describe("cadre end-to-end", () => {
  it("spawns through the daemon, renders output, routes input and approvals", async () => {
    const fake = new FakeAdapter({
      scripted: [
        { kind: "assistant_text", data: { text: "pong" } },
        { kind: "permission_request", data: { requestId: "r-1", tool: "Bash", input: {} } },
      ],
    });
    const registry = new AdapterRegistry();
    registry.register(fake);
    const host = new SessionManager({ registry });
    daemon = await startDaemon({ port: 0, host });

    const client = new TransportClient(`ws://127.0.0.1:${daemon.port}`);
    const out: string[] = [];
    const input = new AsyncEventQueue<string>();
    const run = runSession({
      client,
      spawn: { vendor: "claude", cwd: ".", adapterId: "fake" },
      permissions: "allow",
      userId: "tester",
      stdout: (l) => out.push(l),
      stderr: () => {},
      input,
    });

    await waitFor(() => out.includes("pong"));
    await waitFor(() => fake.decisions.length === 1);
    input.push("hello");
    await waitFor(() => fake.sent.includes("hello"));

    input.close();
    await run;

    expect(fake.decisions[0]).toEqual({ requestId: "r-1", decision: "allow", scope: "once" });
    expect(fake.sent).toContain("hello");
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm --filter cadre test`
Expected: FAIL first — `index.js` does not yet export `startDaemon`/`runSession` (resolution/assertion error) until Step 1 is in place; once Step 1 is applied it should pass. (If Step 1 is already applied, the test passes directly — that is acceptable; the point is a green end-to-end.)

- [ ] **Step 4: Run the full suite**

Run: `pnpm --filter cadre test`
Expected: PASS (deps, format, host, daemon, session-client, cli, e2e). The e2e test drives a real `TransportClient` ↔ real `TransportServer` over loopback with a `FakeAdapter`-backed `SessionManager`.

- [ ] **Step 5: Verify build and typecheck**

Run: `pnpm --filter cadre build && pnpm --filter cadre typecheck`
Expected: `dist/index.js`, `dist/bin.js`, `dist/index.d.ts` emitted; `dist/bin.js` begins with the `#!/usr/bin/env node` shebang; typecheck exits 0.

- [ ] **Step 6: Commit**

```bash
git add packages/cli/src/index.ts packages/cli/src/e2e.test.ts
git commit -m "feat(cli): export public api and add end-to-end test"
```

---

## Self-Review

**Spec coverage:**
- `cadre up` (daemon) + `cadre spawn` (client) only → Tasks 4/6 (up), 5/6 (spawn). ✓
- Composition root wiring the three real adapters → Task 3 (`createAdapterRegistry`/`createSessionHost`). ✓
- Line-oriented rendering → Task 2 (`formatEvent`). ✓
- `util.parseArgs` arg parsing → Task 6. ✓
- `--permissions allow|deny|prompt` (allow/deny auto; prompt consumes next stdin line) → Task 5 (tested all three). ✓
- Default port 7878 / `ws://127.0.0.1:7878` → Tasks 4, 6. ✓
- spawn captures sessionId from `spawned` status; input buffered until known → Task 5 (tested). ✓
- `userId` from OS username; `clientMsgId` counter → Task 5 (`<userId>-<n>`), bin (`os.userInfo`). ✓
- Error handling: connect failure → exit 1; bad args → exit 2 + usage; SIGINT via `waitForShutdown` → Task 6. ✓
- Testing: unit (format, host, parseArgs, runSession policies), e2e with FakeAdapter-backed daemon over real loopback transport → Tasks 2–7. ✓
- Package layout + bin (`dist/bin.js`, shebang) + tooling → Tasks 1, 6. ✓

**Placeholder scan:** No TBD/TODO; every code/command step is concrete. `flush`/`waitFor`/`fakeClient` helpers are inlined in the test files that use them.

**Type consistency:** `formatEvent`, `createAdapterRegistry`/`createSessionHost`, `startDaemon`/`DaemonHandle`, `runSession`/`RunSessionOptions`/`PermissionPolicy`, `parseCliArgs`/`ParsedCommand`/`main`/`CliIo` are consistent across tasks and the final `index.ts`. Commands are built as typed `ClientCommandMsg` literals (no `any`). `SessionManager` is passed where a `@cadre/transport` `SessionHost` is expected (structural match: both use `handle` + `onEvent`). The e2e uses `FakeAdapter` registered under id `"fake"`, and `spawn` passes `adapterId: "fake"` so the registry resolves it.

**Known minor (flagged):** the client renders the daemon's broadcast stream unfiltered (all sessions). For the single-session CLI loop this is correct; per-session filtering arrives with `attach`/targeting later (out of scope). Also, `cadre up`'s long-running wait is driven by an injected `waitForShutdown`, so it is not exercised by a unit test — only `startDaemon` (Task 4) and the parse/dispatch error path (Task 6) are, with the live two-process path left to manual/opt-in use.

# @cadre/transport Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `@cadre/transport` — a local WebSocket transport carrying `@cadre/protocol` messages between a client and the `cadred` session core (a `ws` server wrapping a `SessionHost`, a native-`WebSocket` client for the CLI).

**Architecture:** A pure frame codec (`JSON` + the protocol `safeParse` decoders) sits under a `TransportServer` (wraps any structural `SessionHost`; one `ws` `WebSocketServer` bound to loopback, broadcasting every `DaemonEvent` and routing every decoded `ClientCommand` to `host.handle`) and a `TransportClient` (wraps an injectable socket, default the global `WebSocket`). Transport depends only on `@cadre/protocol` + `ws`, never on `cadred`.

**Tech Stack:** TypeScript, `@cadre/protocol` (workspace), `ws`, native global `WebSocket` (Node 22), tsup, Vitest, pnpm.

---

## File Structure

- `packages/transport/package.json` (**modify** stub if present, else create), `tsconfig.json`, `tsup.config.ts`.
- `src/host.ts` — `SessionHost` interface.
- `src/frame.ts` — `encodeFrame` / `decodeClientFrame` / `decodeDaemonFrame`.
- `src/server.ts` — `TransportServer`.
- `src/client.ts` — `TransportClient` + `ClientSocket`/`SocketFactory`.
- `src/index.ts` — public exports.
- Tests co-located as `*.test.ts`.

> **Commit convention (CLAUDE.md):** Conventional Commits, scope `transport`. **Never** add a `Co-Authored-By: Claude` or `🤖 Generated with` trailer. Work on branch `main` (approved). Use absolute Windows paths with backslashes for all file ops. Intra-package imports use the `.js` extension (ESM `Bundler` resolution).

> **Shared test helper** (paste where used):
> ```ts
> async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
>   const start = Date.now();
>   while (!cond()) {
>     if (Date.now() - start > ms) throw new Error("waitFor timeout");
>     await new Promise((r) => setTimeout(r, 5));
>   }
> }
> ```

---

## Task 1: Package scaffold + SessionHost interface

**Files:**
- Create/replace: `packages/transport/package.json`
- Create: `packages/transport/tsconfig.json`
- Create: `packages/transport/tsup.config.ts`
- Create: `packages/transport/src/host.ts`
- Create: `packages/transport/src/index.ts`
- Test: `packages/transport/src/deps.test.ts`

- [ ] **Step 1: Create `packages/transport/package.json`**

```json
{
  "name": "@cadre/transport",
  "version": "0.0.0",
  "private": true,
  "description": "Local WebSocket transport for @cadre/protocol messages between clients and the cadred session core. See DESIGN.md §5, §11.",
  "license": "MIT",
  "type": "module",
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
    "@cadre/protocol": "workspace:*",
    "ws": "^8.18.0"
  },
  "devDependencies": {
    "@types/node": "^22.0.0",
    "@types/ws": "^8.5.0",
    "tsup": "^8.0.0",
    "typescript": "^5.4.0",
    "vitest": "^1.6.0"
  }
}
```

- [ ] **Step 2: Create `packages/transport/tsconfig.json`**

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist", "types": ["node"] },
  "include": ["src"]
}
```

- [ ] **Step 3: Create `packages/transport/tsup.config.ts`**

```ts
import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
});
```

- [ ] **Step 4: Create `packages/transport/src/host.ts`**

```ts
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

/** Minimal structural interface the transport server bridges (cadred's SessionManager satisfies it). */
export interface SessionHost {
  handle(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
}
```

- [ ] **Step 5: Create `packages/transport/src/index.ts`**

```ts
export type { SessionHost } from "./host.js";
```

- [ ] **Step 6: Write the failing test** — `packages/transport/src/deps.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { decodeClientCommand } from "@cadre/protocol";
import { WebSocketServer } from "ws";

describe("transport dependencies", () => {
  it("resolves @cadre/protocol and ws", () => {
    expect(typeof decodeClientCommand).toBe("function");
    expect(typeof WebSocketServer).toBe("function");
  });
});
```

- [ ] **Step 7: Install dependencies**

Run (repo root): `pnpm install`
Expected: resolves; `@cadre/protocol` linked via workspace; `ws` + `@types/ws` added.

- [ ] **Step 8: Run test, build, typecheck**

Run: `pnpm --filter @cadre/transport test && pnpm --filter @cadre/transport build && pnpm --filter @cadre/transport typecheck`
Expected: test PASS (1 test); `dist/index.js` + `dist/index.d.ts` emitted; typecheck exits 0.

> If `@cadre/protocol` dist is missing, run `pnpm -r build` once first.

- [ ] **Step 9: Commit**

```bash
git add packages/transport pnpm-lock.yaml
git commit -m "build(transport): scaffold package and session host interface"
```

---

## Task 2: Frame codec

**Files:**
- Create: `packages/transport/src/frame.ts`
- Test: `packages/transport/src/frame.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/transport/src/frame.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { encodeFrame, decodeClientFrame, decodeDaemonFrame } from "./frame.js";

describe("frame codec", () => {
  it("round-trips a client command", () => {
    const cmd = { type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1" } as const;
    const decoded = decodeClientFrame(encodeFrame(cmd));
    expect(decoded).toEqual(cmd);
  });

  it("round-trips a daemon event", () => {
    const event = {
      type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-08T10:00:00Z",
      event: { kind: "assistant_text", data: { text: "hi" } },
    } as const;
    const decoded = decodeDaemonFrame(encodeFrame(event));
    expect(decoded).toEqual(event);
  });

  it("returns null on invalid JSON", () => {
    expect(decodeClientFrame("{not json")).toBeNull();
    expect(decodeDaemonFrame("")).toBeNull();
  });

  it("returns null on schema-invalid payloads", () => {
    expect(decodeClientFrame(JSON.stringify({ type: "nope" }))).toBeNull();
    expect(decodeDaemonFrame(JSON.stringify({ type: "session.event", sessionId: "s" }))).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/transport test`
Expected: FAIL — cannot resolve `./frame.js`.

- [ ] **Step 3: Create `packages/transport/src/frame.ts`**

```ts
import { decodeClientCommand, decodeDaemonEvent } from "@cadre/protocol";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

export function encodeFrame(message: ClientCommandMsg | DaemonEventMsg): string {
  return JSON.stringify(message);
}

export function decodeClientFrame(raw: string): ClientCommandMsg | null {
  const parsed = tryParse(raw);
  if (parsed === FAILED) return null;
  const result = decodeClientCommand(parsed);
  return result.success ? result.data : null;
}

export function decodeDaemonFrame(raw: string): DaemonEventMsg | null {
  const parsed = tryParse(raw);
  if (parsed === FAILED) return null;
  const result = decodeDaemonEvent(parsed);
  return result.success ? result.data : null;
}

const FAILED = Symbol("parse-failed");

function tryParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return FAILED;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/transport test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/transport/src/frame.ts packages/transport/src/frame.test.ts
git commit -m "feat(transport): add protocol frame codec"
```

---

## Task 3: TransportServer

**Files:**
- Create: `packages/transport/src/server.ts`
- Test: `packages/transport/src/server.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/transport/src/server.test.ts`

```ts
import { describe, it, expect, afterEach } from "vitest";
import { WebSocket } from "ws";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { SessionHost } from "./host.js";
import { TransportServer } from "./server.js";

async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

class FakeSessionHost implements SessionHost {
  readonly received: ClientCommandMsg[] = [];
  private readonly handlers = new Set<(e: DaemonEventMsg) => void>();
  handle(command: ClientCommandMsg): void { this.received.push(command); }
  onEvent(handler: (e: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }
  emit(event: DaemonEventMsg): void { for (const h of this.handlers) h(event); }
}

let server: TransportServer | undefined;
afterEach(async () => { await server?.stop(); server = undefined; });

function openClient(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

const INPUT: ClientCommandMsg = { type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1" };
const EVENT: DaemonEventMsg = { type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-08T10:00:00Z", event: { kind: "assistant_text", data: { text: "ok" } } };

describe("TransportServer", () => {
  it("routes a decoded client frame to host.handle", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host);
    await server.start();
    const ws = await openClient(server.port);
    ws.send(JSON.stringify(INPUT));
    await waitFor(() => host.received.length === 1);
    expect(host.received[0]).toEqual(INPUT);
    ws.close();
  });

  it("broadcasts host events to connected clients", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host);
    await server.start();
    const ws = await openClient(server.port);
    const got: string[] = [];
    ws.on("message", (data) => got.push(data.toString()));
    host.emit(EVENT);
    await waitFor(() => got.length === 1);
    expect(JSON.parse(got[0])).toEqual(EVENT);
    ws.close();
  });

  it("drops malformed frames without crashing", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host);
    await server.start();
    const ws = await openClient(server.port);
    ws.send("{garbage");
    ws.send(JSON.stringify({ type: "nope" }));
    ws.send(JSON.stringify(INPUT));
    await waitFor(() => host.received.length === 1);
    expect(host.received).toEqual([INPUT]);
    ws.close();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/transport test`
Expected: FAIL — cannot resolve `./server.js`.

- [ ] **Step 3: Create `packages/transport/src/server.ts`**

```ts
import { WebSocketServer, type WebSocket } from "ws";
import { decodeClientFrame, encodeFrame } from "./frame.js";
import type { SessionHost } from "./host.js";

export interface TransportServerOptions {
  port?: number;
  onError?: (err: Error) => void;
}

export class TransportServer {
  private wss: WebSocketServer | undefined;
  private boundPort = 0;

  constructor(
    private readonly host: SessionHost,
    private readonly options: TransportServerOptions = {},
  ) {}

  get port(): number {
    return this.boundPort;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ host: "127.0.0.1", port: this.options.port ?? 0 });
      this.wss = wss;
      wss.on("connection", (socket) => this.onConnection(socket));
      wss.on("error", (err) => this.options.onError?.(err));
      wss.once("error", reject);
      wss.once("listening", () => {
        const address = wss.address();
        if (address && typeof address === "object") this.boundPort = address.port;
        resolve();
      });
    });
  }

  private onConnection(socket: WebSocket): void {
    const unsubscribe = this.host.onEvent((event) => {
      try {
        socket.send(encodeFrame(event));
      } catch (err) {
        this.options.onError?.(err as Error);
      }
    });
    socket.on("message", (data: { toString(): string }) => {
      const command = decodeClientFrame(data.toString());
      if (command) this.host.handle(command);
    });
    socket.on("close", unsubscribe);
    socket.on("error", (err) => this.options.onError?.(err));
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      const wss = this.wss;
      if (!wss) {
        resolve();
        return;
      }
      for (const client of wss.clients) client.close();
      wss.close(() => resolve());
    });
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/transport test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/transport/src/server.ts packages/transport/src/server.test.ts
git commit -m "feat(transport): add websocket server bridging a session host"
```

---

## Task 4: TransportClient

**Files:**
- Create: `packages/transport/src/client.ts`
- Test: `packages/transport/src/client.test.ts`

- [ ] **Step 1: Write the failing test** — `packages/transport/src/client.test.ts`

```ts
import { describe, it, expect } from "vitest";
import type { DaemonEventMsg } from "@cadre/protocol";
import { TransportClient, type ClientSocket } from "./client.js";

// In-memory fake socket implementing the ClientSocket contract.
function fakeSocket() {
  const listeners: Record<string, ((ev: { data?: unknown }) => void)[]> = {};
  const sent: string[] = [];
  let closed = false;
  const socket: ClientSocket = {
    send(data) { sent.push(data); },
    close() { closed = true; emit("close", {}); },
    addEventListener(type, listener) { (listeners[type] ??= []).push(listener); },
  };
  function emit(type: string, ev: { data?: unknown }) {
    for (const l of listeners[type] ?? []) l(ev);
  }
  return { socket, sent, emit, isClosed: () => closed };
}

const EVENT: DaemonEventMsg = { type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-08T10:00:00Z", event: { kind: "assistant_text", data: { text: "hi" } } };

describe("TransportClient", () => {
  it("resolves connect() on open and encodes sent commands", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    fake.emit("open", {});
    await connected;
    client.send({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1" });
    expect(JSON.parse(fake.sent[0])).toEqual({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1" });
  });

  it("dispatches decoded daemon events to handlers and respects unsubscribe", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    fake.emit("open", {});
    await connected;
    const got: DaemonEventMsg[] = [];
    const unsubscribe = client.onEvent((e) => got.push(e));
    fake.emit("message", { data: JSON.stringify(EVENT) });
    expect(got).toEqual([EVENT]);
    unsubscribe();
    fake.emit("message", { data: JSON.stringify(EVENT) });
    expect(got).toEqual([EVENT]); // no second delivery
  });

  it("ignores malformed inbound frames", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    fake.emit("open", {});
    await connected;
    const got: DaemonEventMsg[] = [];
    client.onEvent((e) => got.push(e));
    fake.emit("message", { data: "{garbage" });
    fake.emit("message", { data: JSON.stringify({ type: "nope" }) });
    expect(got).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/transport test`
Expected: FAIL — cannot resolve `./client.js`.

- [ ] **Step 3: Create `packages/transport/src/client.ts`**

```ts
import { decodeDaemonFrame, encodeFrame } from "./frame.js";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

type EventHandler = (event: DaemonEventMsg) => void;

/** Structural subset of the WebSocket API the client uses (keeps us off the global WebSocket type). */
export interface ClientSocket {
  send(data: string): void;
  close(): void;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (ev: { data?: unknown }) => void,
    options?: { once?: boolean },
  ): void;
}

export type SocketFactory = (url: string) => ClientSocket;

const globalWebSocket = (globalThis as { WebSocket?: new (url: string) => unknown }).WebSocket;

export class TransportClient {
  private socket: ClientSocket | undefined;
  private readonly handlers = new Set<EventHandler>();
  private readonly socketFactory: SocketFactory;

  constructor(private readonly url: string, options: { socketFactory?: SocketFactory } = {}) {
    this.socketFactory =
      options.socketFactory ??
      ((u) => {
        if (!globalWebSocket) throw new Error("global WebSocket is not available");
        return new globalWebSocket(u) as unknown as ClientSocket;
      });
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = this.socketFactory(this.url);
      this.socket = socket;
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("websocket connection error")), { once: true });
      socket.addEventListener("message", (ev) => {
        const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
        const event = decodeDaemonFrame(raw);
        if (event) for (const handler of this.handlers) handler(event);
      });
    });
  }

  send(command: ClientCommandMsg): void {
    this.socket?.send(encodeFrame(command));
  }

  onEvent(handler: EventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      const socket = this.socket;
      if (!socket) {
        resolve();
        return;
      }
      socket.addEventListener("close", () => resolve(), { once: true });
      socket.close();
    });
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/transport test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/transport/src/client.ts packages/transport/src/client.test.ts
git commit -m "feat(transport): add websocket client over an injectable socket"
```

---

## Task 5: Public exports + end-to-end integration + verification

**Files:**
- Modify: `packages/transport/src/index.ts`
- Test: `packages/transport/src/e2e.test.ts`

- [ ] **Step 1: Replace `packages/transport/src/index.ts`**

```ts
export type { SessionHost } from "./host.js";
export { encodeFrame, decodeClientFrame, decodeDaemonFrame } from "./frame.js";
export { TransportServer, type TransportServerOptions } from "./server.js";
export { TransportClient, type ClientSocket, type SocketFactory } from "./client.js";
```

- [ ] **Step 2: Write the failing test** — `packages/transport/src/e2e.test.ts`

```ts
import { describe, it, expect, afterEach } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { SessionHost, TransportServer, TransportClient } from "./index.js";

async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

class FakeSessionHost implements SessionHost {
  readonly received: ClientCommandMsg[] = [];
  private readonly handlers = new Set<(e: DaemonEventMsg) => void>();
  handle(command: ClientCommandMsg): void { this.received.push(command); }
  onEvent(handler: (e: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }
  emit(event: DaemonEventMsg): void { for (const h of this.handlers) h(event); }
}

const INPUT: ClientCommandMsg = { type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1" };
const EVENT: DaemonEventMsg = { type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-08T10:00:00Z", event: { kind: "assistant_text", data: { text: "ok" } } };

let server: TransportServer | undefined;
const clients: TransportClient[] = [];
afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients.length = 0;
  await server?.stop();
  server = undefined;
});

describe("transport end-to-end", () => {
  it("round-trips a command and broadcasts an event to two clients", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host);
    await server.start();

    const a = new TransportClient(`ws://127.0.0.1:${server.port}`);
    const b = new TransportClient(`ws://127.0.0.1:${server.port}`);
    clients.push(a, b);
    await a.connect();
    await b.connect();

    const gotA: DaemonEventMsg[] = [];
    const gotB: DaemonEventMsg[] = [];
    a.onEvent((e) => gotA.push(e));
    b.onEvent((e) => gotB.push(e));

    a.send(INPUT);
    await waitFor(() => host.received.length === 1);
    expect(host.received[0]).toEqual(INPUT);

    host.emit(EVENT);
    await waitFor(() => gotA.length === 1 && gotB.length === 1);
    expect(gotA[0]).toEqual(EVENT);
    expect(gotB[0]).toEqual(EVENT);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm --filter @cadre/transport test`
Expected: FAIL — `index.js` does not export `TransportServer`/`TransportClient` yet (resolve/assertion error).

- [ ] **Step 4: Run the full suite**

Run: `pnpm --filter @cadre/transport test`
Expected: PASS (deps, frame, server, client, e2e). The e2e test uses the real default global `WebSocket` client against the real `ws` server on loopback.

- [ ] **Step 5: Verify build and typecheck**

Run: `pnpm --filter @cadre/transport build && pnpm --filter @cadre/transport typecheck`
Expected: `dist/index.js` + `dist/index.d.ts` emitted; typecheck exits 0.

- [ ] **Step 6: Commit**

```bash
git add packages/transport/src/index.ts packages/transport/src/e2e.test.ts
git commit -m "feat(transport): export public api and add end-to-end test"
```

---

## Self-Review

**Spec coverage:**
- Local WebSocket: `ws` server (Task 3) + native global `WebSocket` client (Task 4). ✓
- Decoupled `SessionHost` interface; transport depends only on `@cadre/protocol` + `ws` → Task 1 (`host.ts`), no `cadred` import anywhere. ✓
- Frame codec = JSON + protocol `safeParse`, never throws, `null` on bad input → Task 2. ✓
- Server binds `127.0.0.1`, injectable port (default 0), broadcasts events, routes decoded commands, drops malformed, `start`/`stop`, exposes `port`, `onError` hook → Task 3. ✓
- Client wraps injectable socket (default global `WebSocket`), `connect`/`send`/`onEvent`(+unsubscribe)/`close`, drops malformed inbound → Task 4. ✓
- Broadcast to all clients (no targeting); no auth, loopback only → Tasks 3, 5 (two-client broadcast asserted). ✓
- Testing: pure frame unit tests; integration on `127.0.0.1:0` with `FakeSessionHost`; command→handle, event→client, two-client broadcast, cleanup → Tasks 2, 3, 5. ✓
- Package layout + tooling (tsup/vitest/tsconfig.base/@types/node/@types/ws) → Task 1. ✓

**Placeholder scan:** No TBD/TODO; every code/command step is concrete. The `waitFor`/`FakeSessionHost` helpers are repeated in full in each test file that needs them (not cross-referenced).

**Type consistency:** `SessionHost`, `encodeFrame`/`decodeClientFrame`/`decodeDaemonFrame`, `TransportServer(host, options?)` with `.port`/`start`/`stop`, `TransportClient(url, {socketFactory?})` with `connect`/`send`/`onEvent`/`close`, and `ClientSocket`/`SocketFactory` are used consistently across tasks and the final `index.ts`. The codec uses a `FAILED` symbol sentinel so a valid JSON `null`/`0`/`""` payload isn't confused with a parse failure. The client avoids the global `WebSocket` *type* via the `ClientSocket` structural interface + a `globalThis` runtime lookup, so typecheck doesn't depend on DOM/global WebSocket typings.

**Known minor (flagged):** `TransportServer.start()` attaches both `once("error", reject)` and `on("error", onError)`; after `listening` resolves, a later error reaching the stale `reject` is a no-op (the promise is settled) and also reaches `onError`. Harmless; noted so a reviewer doesn't flag the double handler.

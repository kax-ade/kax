# @cadre/transport — Design

> Status: Approved · Date: 2026-06-08 · Component: `transport` (DESIGN.md §5, §11) · Phase 1a sub-project 3 of 4

## Purpose

`@cadre/transport` carries `@cadre/protocol` messages between a client and the
daemon over a **local WebSocket** (DESIGN.md §11, Phase 1a). The server half
wraps the `cadred` session core; the client half is what the `cadre` CLI
(sub-project 4) uses. Because the protocol is transport-agnostic, the Phase 4
P2P/WebRTC data path (DESIGN.md §5) later swaps in behind this same message
contract without touching the daemon or CLI.

This is the third of four Phase 1a sub-projects (protocol, adapter, and the
cadred session core are done).

## Constraints & decisions

- **Local WebSocket** — `ws` library for the server (Node has no built-in WS
  server); the **native global `WebSocket`** for the client (Node 22 and
  browsers/webview both provide it — DESIGN.md §4.4). Swappable for WebRTC in
  Phase 4.
- **Decoupled from `cadred`** — the server wraps any object satisfying a small
  structural `SessionHost` interface; transport depends only on `@cadre/protocol`
  and `ws`, never on `cadred`. `cadred`'s `SessionManager` satisfies the
  interface structurally; a later composition root wires them together.
- **New package** `packages/transport` (`@cadre/transport`). Tooling mirrors the
  others: tsup (ESM + `.d.ts`), Vitest, root `tsconfig.base.json`, `@types/node`.
- **Broadcast, no targeting** — every connected client receives every
  `DaemonEvent`; any client may send commands. Per-session/per-client targeting,
  presence, and roles (DESIGN.md §7) are deferred.
- **No auth, loopback only** — the server binds `127.0.0.1`. Auth/tokens, TLS,
  and E2E encryption belong to the relay/P2P phases and are out of scope.

## The structural host interface

```ts
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

export interface SessionHost {
  handle(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void; // returns unsubscribe
}
```

`cadred`'s `SessionManager` already exposes exactly `handle` and `onEvent`, so it
is a `SessionHost` with no adapter code.

## Components

### `frame.ts` — wire codec (pure)

```ts
export function encodeFrame(message: ClientCommandMsg | DaemonEventMsg): string;
export function decodeClientFrame(raw: string): ClientCommandMsg | null;
export function decodeDaemonFrame(raw: string): DaemonEventMsg | null;
```

- `encodeFrame` = `JSON.stringify(message)`.
- `decodeClientFrame` / `decodeDaemonFrame` = `JSON.parse` wrapped in try/catch,
  then the protocol's `decodeClientCommand` / `decodeDaemonEvent` (`safeParse`);
  return `null` on invalid JSON or schema mismatch. **Never throws** — this is
  the zero-trust boundary for the wire (DESIGN.md §10).

### `TransportServer` — `server.ts`

Wraps a `SessionHost` + a `ws` `WebSocketServer`.

```ts
export class TransportServer {
  constructor(host: SessionHost, options?: { port?: number; onError?: (e: Error) => void });
  start(): Promise<void>;      // binds 127.0.0.1:port (default port 0 = OS-assigned)
  readonly port: number;       // resolved after start()
  stop(): Promise<void>;       // closes all sockets + the server
}
```

- On `start()`: create `WebSocketServer({ host: "127.0.0.1", port })`; resolve
  once listening; record the bound `port`.
- Per connection: register `host.onEvent` → send `encodeFrame(event)` to that
  socket; on socket `close`, unsubscribe. On socket `message`:
  `decodeClientFrame(raw)` → if non-null, `host.handle(command)`; if null, drop
  (optionally `onError`). Socket-level errors go to `onError`, not thrown.
- `stop()`: unsubscribe and close every connection, then close the server.

### `TransportClient` — `client.ts`

Wraps the native global `WebSocket`.

```ts
export class TransportClient {
  constructor(url: string, options?: { socketFactory?: (url: string) => WebSocket });
  connect(): Promise<void>;    // resolves on open
  send(command: ClientCommandMsg): void;   // encodeFrame → socket.send
  onEvent(handler: (event: DaemonEventMsg) => void): () => void; // unsubscribe
  close(): Promise<void>;
}
```

- `socketFactory` defaults to `(url) => new WebSocket(url)` (global). Injectable
  for tests.
- Inbound messages: `decodeDaemonFrame` → if non-null, dispatch to handlers; drop
  malformed.

## Data flow

```
CLI → client.send(cmd) → [WS text frame] → server → host.handle(cmd) → SessionManager
SessionManager → host.onEvent → server broadcasts [WS text frame] → client.onEvent(event) → CLI
```

## Error handling

- Malformed / non-decodable frames are dropped on both ends; codecs return
  `null`, never throw.
- A closed connection unsubscribes its event handler so the host's handler set
  doesn't leak.
- `server.stop()` / `client.close()` always tear down cleanly.
- Socket/server errors surface via the optional `onError` hook, not exceptions.

## Testing

- **Pure unit (`frame.ts`):** round-trip encode/decode for each message type;
  invalid JSON → `null`; schema-invalid payload → `null`.
- **Integration (real `ws` on `127.0.0.1:0`):** start a `TransportServer` over a
  `FakeSessionHost` (records `handle` calls; exposes a method to emit events);
  connect a `TransportClient`; assert:
  - a `send`-ed command arrives at `host.handle`,
  - an emitted `DaemonEvent` arrives at `client.onEvent`,
  - two clients both receive a broadcast event,
  - `stop()`/`close()` clean up (no further delivery).
  Loopback + OS-assigned port keeps it fast and deterministic.

## Package layout

```
packages/transport/
  src/
    host.ts      # SessionHost interface
    frame.ts     # encode/decode codec
    server.ts    # TransportServer (ws WebSocketServer)
    client.ts    # TransportClient (native WebSocket)
    index.ts     # public exports
  tsconfig.json
  tsup.config.ts
  package.json   # deps: @cadre/protocol, ws; dev: @types/ws, @types/node, tsup, vitest, typescript
```

## Out of scope

- Auth/tokens, TLS, E2E encryption (relay/P2P phases).
- Relay, signaling, machine UUID/registry, multi-machine.
- WebRTC / P2P data channels (Phase 4 — swaps in behind this protocol).
- Per-session/per-client event targeting, presence, attribution, roles (§7).
- The runnable `cadred` process bootstrap and the `cadre` CLI (sub-project 4).
- Reconnect/resume on dropped connections.

# Phase 4c — Resilience, IP-privacy, telemetry, housekeeping: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (or
> subagent-driven-development) — implement task-by-task with TDD.
>
> **Repo override (CLAUDE.md):** coding tasks dispatch to Codex via the `codex` MCP server
> (`danger-full-access`, `approval-policy: never`); Codex edits files only — the orchestrator
> runs all tests/builds/commits and the reviews. Commits to `main`, Conventional Commits,
> no AI co-author trailers.

**Goal:** Make the 4b data path production-grade — automatic re-establish with backoff, the
`relayOnly` IP-privacy mode end-to-end, active-path/candidate-pair telemetry — and close out
Phase 4 (delete `spike/p2p/`, update DESIGN.md/CLAUDE.md). Spec:
`docs/superpowers/specs/2026-06-12-phase4c-resilience-privacy-design.md`.

**Architecture:** `WebRTCDataPath` gains `activePath()` (classify the selected candidate
pair). `RelayTransportClient` gains a data-path supervisor: one establish attempt at a time,
fresh `peerId` per attempt, exponential backoff on close/failure, immediate retry on socket
reconnect, socket floor meanwhile. The daemon honors offer-`relayOnly` (already passed
through in 4b) plus a machine-wide force (`CADRE_RELAY_ONLY`). Both ends log structured
path-transition lines via an injectable `log` (default `console.error`).

**Tech Stack:** as 4b (TypeScript ESM, vitest; no new deps).

---

## File structure

| File | Action | Responsibility |
| --- | --- | --- |
| `packages/transport/src/webrtc/data-path.ts` (+ test) | Modify | `activePath()` + pair classification. |
| `packages/transport/src/relay-client.ts` (+ test) | Modify | Reconnect supervisor, `relayOnly` already present, `log`, transition logging; reconnect-coverage test. |
| `packages/daemon/src/forwarder.ts` (+ test) | Modify | `relayOnly` force, open/close telemetry logging. |
| `packages/cli/src/daemon.ts` | Modify | `CADRE_RELAY_ONLY` env → forwarder `relayOnly`. |
| `packages/cli/src/cli.ts` (+ `cli.test.ts`) | Modify | `--relay-only` spawn flag → client option. |
| `packages/client/src/store/store.ts`, `components/RelayControls.tsx` (+ test), `store/controller.ts` | Modify | `RelayUser.relayOnly` setting + checkbox + pass-through. |
| `spike/p2p/` | Delete | Committed disposition: removed once Phase 4 is built. |
| `DESIGN.md`, `CLAUDE.md` | Modify | Phase 4 done; follow-ups resolved/left-tracked. |

---

## Task 1: `activePath()` on `WebRTCDataPath`

**Files:** Modify `packages/transport/src/webrtc/data-path.ts`, `packages/transport/src/webrtc/data-path.test.ts`.

- [ ] **Step 1: Failing tests** — append to the describe in `data-path.test.ts` (reuse
  `makeFakePeer`/`makeSignaling`; give the fake peer a settable pair by assigning to a
  local `let pair: { local: string; remote: string } | undefined` captured by
  `selectedCandidatePair: () => pair` — adapt the existing fake minimally):

```typescript
  it("classifies the active path from the selected candidate pair", async () => {
    const peers: FakePeer[] = [];
    let pair: { local: string; remote: string } | undefined;
    const signaling = makeSignaling();
    const path = new WebRTCDataPath({
      role: "offerer", machineId: "m-1", peerId: "p-1", iceServers: [],
      peerFactory: (opts) => {
        const p = makeFakePeer(opts);
        p.selectedCandidatePair = () => pair;
        peers.push(p);
        return p;
      },
      signaling,
    });
    await path.start();
    expect(path.activePath()).toBe("relay-socket"); // not open yet
    peers[0]!.fireOpen();
    expect(path.activePath()).toBe("direct"); // open, no pair info -> assume direct
    pair = { local: "candidate:1 1 UDP 999 10.0.0.2 50000 typ host", remote: "candidate:2 1 UDP 999 93.184.216.34 3478 typ relay raddr ..." };
    expect(path.activePath()).toBe("relay-turn");
    pair = { local: "candidate:1 1 UDP 999 10.0.0.2 50000 typ host", remote: "candidate:2 1 UDP 999 10.0.0.3 50001 typ host" };
    expect(path.activePath()).toBe("direct");
    pair = { local: "candidate:1 1 UDP 999 1.2.3.4 60000 typ srflx raddr 10.0.0.2", remote: "candidate:2 1 UDP 999 5.6.7.8 60001 typ srflx" };
    expect(path.activePath()).toBe("direct"); // srflx is still peer-to-peer
    peers[0]!.fireClose();
    expect(path.activePath()).toBe("relay-socket");
  });
```

- [ ] **Step 2: Verify failure** — `pnpm --filter @cadre/transport test` → FAIL.

- [ ] **Step 3: Implement** — in `data-path.ts` add the type + method:

```typescript
export type ActiveDataPath = "direct" | "relay-turn" | "relay-socket";
```

```typescript
  /** 4c telemetry: where session frames currently flow (overview §2 preference order).
   *  "direct" = P2P (host/srflx pair), "relay-turn" = WebRTC via a TURN relay candidate,
   *  "relay-socket" = channel not open, owner is on the socket.io floor. */
  activePath(): ActiveDataPath {
    if (!this.open) return "relay-socket";
    const pair = this.selectedCandidatePair();
    if (!pair) return "direct"; // open but backend can't report a pair
    return / typ relay/.test(pair.local) || / typ relay/.test(pair.remote) ? "relay-turn" : "direct";
  }
```

  Export the type from `index.ts` and `client-entry.ts`: add `type ActiveDataPath` to the
  existing `data-path.js` export line in both.

- [ ] **Step 4: Verify pass** — `pnpm --filter @cadre/transport test && pnpm --filter @cadre/transport typecheck`.

- [ ] **Step 5: Commit** — `feat(transport): activePath telemetry on the WebRTC data path`

---

## Task 2: Client data-path supervisor (reconnect + logging)

**Files:** Modify `packages/transport/src/relay-client.ts`, `packages/transport/src/relay-client.test.ts`.

Behavior pinned (spec §1, §3):
- One establish attempt at a time; each attempt uses a **fresh `peerId`** (the 4b
  `startDataPath` body already creates the path; it becomes the single-attempt step).
- On path close or establish failure: schedule a retry after `baseMs * 2^n` capped at
  `maxMs` (defaults 1000/30000); reset the backoff when a channel opens.
- On socket `connect` (reconnect): retry immediately (reset backoff) if not open.
- `close()` stops the supervisor (clear any pending timer; no further attempts).
- Structured log lines via `options.log` (default `(line) => console.error(line)`):
  on open → `[cadre:webrtc] data path open path=<activePath> pairLocal=<local> pairRemote=<remote>`
  (omit pair fields when undefined); on close →
  `[cadre:webrtc] data path closed, on relay-socket floor (retry in <ms>ms)`.

- [ ] **Step 1: Failing tests** — append to `relay-client.test.ts` (reuse
  `makeControllablePeer`, `/ice-servers` fetch branch, `uplink.signals`):

```typescript
  it("re-establishes a closed data path with a new peerId under backoff, floor meanwhile", async () => {
    const peers: ReturnType<typeof makeControllablePeer>[] = [];
    const logs: string[] = [];
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      peerFactory: () => { const p = makeControllablePeer(); peers.push(p); return p as never; },
      dataPathRetry: { baseMs: 5, maxMs: 20 },
      log: (line) => logs.push(line),
    });
    await client.connect();
    peers[0]!.fireOffer();
    await vi.waitFor(() => expect(uplink.signals).toHaveLength(1));
    peers[0]!.fireOpen();
    await vi.waitFor(() => expect(client.dataPathOpen).toBe(true));

    peers[0]!.fireClose(); // drop the channel
    expect(client.dataPathOpen).toBe(false);
    // floor carries frames while re-establishing
    client.send({ type: "session.list" });
    await vi.waitFor(() => expect(uplink.frames.length).toBeGreaterThan(0));
    // a fresh attempt arrives with a NEW peerId
    await vi.waitFor(() => expect(peers.length).toBeGreaterThanOrEqual(2));
    peers.at(-1)!.fireOffer();
    await vi.waitFor(() => expect(uplink.signals.length).toBeGreaterThanOrEqual(2));
    const ids = (uplink.signals as { peerId: string }[]).map((s) => s.peerId);
    expect(new Set(ids).size).toBe(ids.length); // every attempt has its own peerId
    peers.at(-1)!.fireOpen();
    await vi.waitFor(() => expect(client.dataPathOpen).toBe(true));
    expect(logs.some((l) => l.includes("data path open"))).toBe(true);
    expect(logs.some((l) => l.includes("relay-socket floor"))).toBe(true);
  });

  it("re-joins rooms, re-fetches grants, and restarts the data path after a relay drop", async () => {
    const peers: ReturnType<typeof makeControllablePeer>[] = [];
    client = new RelayTransportClient({
      relayUrl: `http://127.0.0.1:${port}`, machineId: MACHINE_ID,
      identity: { userId: "u-1", publicKey: userKp.publicKey, secretKey: userKp.secretKey },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      peerFactory: () => { const p = makeControllablePeer(); peers.push(p); return p as never; },
      dataPathRetry: { baseMs: 5, maxMs: 20 },
      log: () => undefined,
    });
    await client.connect();
    peers[0]!.fireOffer();
    await vi.waitFor(() => expect(uplink.signals).toHaveLength(1));
    peers[0]!.fireOpen();
    await vi.waitFor(() => expect(client.dataPathOpen).toBe(true));
    const joinsBefore = uplink.joins.length;
    const fetchesBefore = keysFetches;

    serverSockets.at(-1)!.disconnect(true); // relay drops the connection
    // socket.io auto-reconnects; the client re-joins + re-fetches (long-tracked §11 follow-up)
    await vi.waitFor(() => expect(uplink.joins.length).toBeGreaterThan(joinsBefore), { timeout: 10_000 });
    await vi.waitFor(() => expect(keysFetches).toBeGreaterThan(fetchesBefore), { timeout: 10_000 });
    // and the data path supervisor starts a fresh attempt on the new connection
    await vi.waitFor(() => expect(peers.length).toBeGreaterThanOrEqual(2), { timeout: 10_000 });
  });
```

  Note: the second test relies on socket.io-client's default `reconnection: true`; the
  client's io options today only set `auth`/`transports`, so reconnection is on. The old
  path's `fireClose` may also schedule a retry — the assertions tolerate extra attempts
  (`>= 2`, unique peerIds).

- [ ] **Step 2: Verify failure** — `pnpm --filter @cadre/transport test` → FAIL (unknown
  options `dataPathRetry`/`log`).

- [ ] **Step 3: Implement in `relay-client.ts`:**

Options:

```typescript
  /** 4c: data-path re-establish backoff (test hook). Defaults: base 1000ms, max 30000ms. */
  dataPathRetry?: { baseMs?: number; maxMs?: number };
  /** 4c: structured telemetry sink. Default: console.error. */
  log?: (line: string) => void;
```

Fields:

```typescript
  private dataPathAttempts = 0;
  private dataPathTimer?: ReturnType<typeof setTimeout>;
  private dataPathClosed = false; // set by close(): no further attempts
```

Replace the 4b `if (this.options.peerFactory) await this.startDataPath(socket);` line in
`connect()` with:

```typescript
    if (this.options.peerFactory) {
      await this.startDataPath(socket);
      // A relay reconnect lands on a fresh connection: retry immediately if the path is down.
      socket.on("connect", () => {
        if (!this.dataPath?.isOpen) this.restartDataPath(socket, 0);
      });
    }
```

Rework `startDataPath` (keep the 4b body; add the supervisor hooks). After constructing
`path` and `path.onFrame(...)`, add:

```typescript
    const log = this.options.log ?? ((line: string) => console.error(line));
    path.onStateChange((state) => {
      if (state === "open") {
        this.dataPathAttempts = 0;
        const pair = path.selectedCandidatePair();
        log(`[cadre:webrtc] data path open path=${path.activePath()}${pair ? ` pairLocal=${pair.local} pairRemote=${pair.remote}` : ""}`);
      } else if (state === "closed") {
        const delay = this.nextRetryDelay();
        log(`[cadre:webrtc] data path closed, on relay-socket floor (retry in ${delay}ms)`);
        this.restartDataPath(socket, delay);
      }
    });
```

and change the trailing establish block to retry on failure:

```typescript
    try {
      await path.start();
      this.dataPath = path;
    } catch {
      path.close(); // peer backend unavailable: stay on the floor
      this.restartDataPath(socket, this.nextRetryDelay());
    }
```

Add the helpers:

```typescript
  private nextRetryDelay(): number {
    const base = this.options.dataPathRetry?.baseMs ?? 1000;
    const max = this.options.dataPathRetry?.maxMs ?? 30000;
    const delay = Math.min(base * 2 ** this.dataPathAttempts, max);
    this.dataPathAttempts += 1;
    return delay;
  }

  /** Schedule a single fresh establish attempt (new peerId — paths are single-use). */
  private restartDataPath(socket: Socket, delayMs: number): void {
    if (this.dataPathClosed) return;
    if (this.dataPathTimer) clearTimeout(this.dataPathTimer);
    this.dataPathTimer = setTimeout(() => {
      this.dataPathTimer = undefined;
      if (this.dataPathClosed) return;
      this.dataPath?.close();
      this.dataPath = undefined;
      void this.startDataPath(socket);
    }, delayMs);
  }
```

In `close()`, before the existing data-path lines:

```typescript
    this.dataPathClosed = true;
    if (this.dataPathTimer) clearTimeout(this.dataPathTimer);
    this.dataPathTimer = undefined;
```

- [ ] **Step 4: Verify pass** — `pnpm --filter @cadre/transport test && pnpm --filter @cadre/transport typecheck` (existing tests stay green: no `peerFactory` → supervisor never engages).

- [ ] **Step 5: Commit** — `feat(transport): data-path supervisor — backoff re-establish, reconnect restart, path telemetry`

---

## Task 3: Daemon — relay-only force + answerer telemetry

**Files:** Modify `packages/daemon/src/forwarder.ts`, `packages/daemon/src/forwarder.test.ts`, `packages/cli/src/daemon.ts`.

- [ ] **Step 1: Failing tests** — append to `forwarder.test.ts` (extend `makeHarness`'s
  `extra` param to `{ peerFactory?: PeerFactory; relayOnly?: boolean; log?: (line: string) => void }`,
  passing both through to the forwarder options):

```typescript
  it("forces relay-only answerer peers when configured machine-wide", async () => {
    const peers: ReturnType<typeof makeFakePeer>[] = [];
    const h = makeHarness({
      relayOnly: true,
      peerFactory: (opts) => { const p = makeFakePeer(); p.opts = opts as never; peers.push(p); return p as never; },
    });
    await h.forwarder.start();
    h.socket.emit("signal", {
      type: "relay.signal", machineId: "m-relay", peerId: "p-1", senderUserId: "u-owner",
      body: { kind: "offer", sdp: "v=0" }, // offer does NOT request relayOnly
    });
    await settle(); await settle();
    expect((peers[0]!.opts as { relayOnly?: boolean }).relayOnly).toBe(true);
  });

  it("logs a structured line when a channel opens", async () => {
    const peers: ReturnType<typeof makeFakePeer>[] = [];
    const logs: string[] = [];
    const h = makeHarness({
      log: (line) => logs.push(line),
      peerFactory: () => { const p = makeFakePeer(); peers.push(p); return p as never; },
    });
    await h.forwarder.start();
    h.socket.emit("signal", {
      type: "relay.signal", machineId: "m-relay", peerId: "p-1", senderUserId: "u-owner",
      body: { kind: "offer", sdp: "v=0" },
    });
    await settle(); await settle();
    peers[0]!.fireOpen();
    expect(logs.some((l) => l.includes("data path open") && l.includes("user=u-owner"))).toBe(true);
    peers[0]!.fireClose();
    expect(logs.some((l) => l.includes("data path closed") && l.includes("user=u-owner"))).toBe(true);
  });
```

- [ ] **Step 2: Verify failure** — `pnpm --filter cadred test` → FAIL.

- [ ] **Step 3: Implement in `forwarder.ts`** — options:

```typescript
  /** 4c: force iceTransportPolicy "relay" on every answerer peer regardless of the offer
   *  (machine-wide IP privacy; CADRE_RELAY_ONLY in the daemon composition root). */
  relayOnly?: boolean;
  /** 4c: structured telemetry sink. Default: console.error. */
  log?: (line: string) => void;
```

In `onSignal`'s path construction change `relayOnly: msg.relayOnly,` to
`relayOnly: msg.relayOnly || this.options.relayOnly,` (drop the 4b pass-through comment).
After `path.onFrame(...)` add:

```typescript
    const log = this.options.log ?? ((line: string) => console.error(line));
    path.onStateChange((state) => {
      if (state === "open") {
        const pair = path.selectedCandidatePair();
        log(`[cadred:webrtc] data path open user=${sender} path=${path.activePath()}${pair ? ` pairLocal=${pair.local} pairRemote=${pair.remote}` : ""}`);
      } else if (state === "closed") {
        log(`[cadred:webrtc] data path closed user=${sender}, replies fall back to the relay socket`);
      }
    });
```

- [ ] **Step 4: Wire the env** — in `packages/cli/src/daemon.ts`'s forwarder construction add:

```typescript
      relayOnly: ["1", "true"].includes(process.env.CADRE_RELAY_ONLY ?? ""),
```

- [ ] **Step 5: Verify pass** — `pnpm --filter cadred test && pnpm --filter cadred typecheck && pnpm --filter cadre typecheck`.

- [ ] **Step 6: Commit** — `feat(cadred): machine-wide relay-only mode + answerer path telemetry`

---

## Task 4: CLI flag + desktop setting

**Files:** Modify `packages/cli/src/cli.ts`, `packages/cli/src/cli.test.ts`,
`packages/client/src/store/store.ts`, `packages/client/src/components/RelayControls.tsx`,
`packages/client/src/store/controller.ts`. Check `RelayControls.test.tsx` and adapt if it
snapshots the form.

- [ ] **Step 1: Failing CLI test** — in `cli.test.ts` `describe("parseCliArgs")` add:

```typescript
  it("parses --relay-only for relay-mode spawns", () => {
    const parsed = parseCliArgs(["spawn", "--vendor", "claude", "--machine", "m-1", "--relay-only"]);
    expect(parsed).toMatchObject({ cmd: "spawn", machine: "m-1", relayOnly: true });
    expect(parseCliArgs(["spawn", "--vendor", "claude"])).toMatchObject({ cmd: "spawn", relayOnly: false });
  });
```

- [ ] **Step 2: Implement CLI** — in `cli.ts`: add `relayOnly: boolean` to the spawn variant
  of `ParsedCommand`; add `"relay-only": { type: "boolean" }` to the spawn `parseArgs`
  options; include `relayOnly: values["relay-only"] ?? false` in the returned spawn object;
  add `[--relay-only]` to the spawn usage line (after `[--machine <machineId>]`, noting TURN-only
  candidates / no IP disclosure); pass `relayOnly: parsed.relayOnly` into the
  `RelayTransportClient` options in the relay branch.

- [ ] **Step 3: Desktop setting** — in `store.ts` add `relayOnly?: boolean` to
  `RelayUser`. In `RelayControls.tsx`, in the connected (`relayUser ?`) branch add a
  small labeled checkbox following the file's existing styling:

```tsx
              <label className="flex items-center gap-1 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={relayUser.relayOnly ?? false}
                  onChange={(event) => setRelayUser({ ...relayUser, relayOnly: event.target.checked })}
                />
                relay-only (hide IP from peers)
              </label>
```

  (use the store's existing `setRelayUser` accessor the same way the file already does —
  check how it obtains store setters and follow that). In `controller.ts` add
  `relayOnly: relayUser.relayOnly,` to the `RelayTransportClient` options.

- [ ] **Step 4: Verify** — `pnpm --filter cadre test && pnpm --filter @cadre/client test && pnpm -r typecheck`.

- [ ] **Step 5: Commit** — `feat(cli): --relay-only flag; feat scope desktop: relay-only setting` →
  two commits: `feat(cli): --relay-only spawn flag (TURN-only candidates)` and
  `feat(desktop): relay-only privacy setting for relay sessions`.

---

## Task 5: Housekeeping — spike deletion + docs

**Files:** Delete `spike/p2p/`; modify `DESIGN.md`, `CLAUDE.md`.

- [ ] **Step 1: Delete the spike** — `git rm -r spike/p2p` (its committed disposition:
  "kept until Phase 4 planning begins, then deleted"; the findings docs remain). If
  `spike/` is then empty, remove it.

- [ ] **Step 2: DESIGN.md** (orchestrator-authored, not Codex):
  - Build-status header (line ~9): add Phase 4 to the implemented list; drop "The local
    WebSocket transport (§5) stands in for the P2P data path until Phase 4."
  - §4.3: note signaling forward + `GET /ice-servers` TURN issuance are implemented.
  - §5: mark the WebRTC data path implemented (4b/4c), keep webrtc-rs fallback note.
  - §9: note TURN provisioning + relay-only mode shipped.
  - §11 table: Phase 4 row gets ✅; add a "Phase 4 is done" progress paragraph (4a/4b/4c
    summary + the data-path preference order + what stayed on the socket floor and why).
  - §11 tracked follow-ups: remove "Automatic reconnect" (done: socket reconnect test +
    WebRTC supervisor); keep Codex-approval live validation; add IPv6 opportunistic check
    + NAT-classification telemetry as deliberately-left-tracked (environmental/live-only).
  - §13: mark the collaborator-IP-disclosure question resolved (relay-only mode); mark
    TURN-over-TCP/TLS:443 as configured-but-untested (coturn stanza ships commented).
- [ ] **Step 3: CLAUDE.md** — extend the phase-status sentence: Phase 4 (P2P transport:
  WebRTC data channels with relay signaling + TURN, socket floor retained) built and
  tested end-to-end.
- [ ] **Step 4: Verify** — `pnpm -r test && pnpm -r build` one final time.
- [ ] **Step 5: Commits** — `chore: delete spike/p2p (Phase 4 built; findings docs remain)`
  and `docs: record Phase 4 completion (WebRTC data path, relay-only, telemetry)`.

---

## Notes for the implementer

- Task order 1 → 2 → 3 → 4 → 5; Task 2 and 3 both depend on Task 1's `activePath()`.
- The supervisor must never run two establish attempts concurrently and never act after
  `close()` — the `dataPathClosed` flag + single `dataPathTimer` are the mechanism.
- Defaults must keep every existing test green: no `peerFactory` → none of this engages.
- Verify harness names against the working tree at implement time (they are quoted from
  post-4b main).

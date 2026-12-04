import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport/client";
import { createController } from "./controller.js";
import { createSessionStore } from "./store.js";

/*
  **Its own file, because these cases count every timer on the fake clock** (#993, #802, #983).

  `vi.getTimerCount()` is global: it counts whatever anything in the process scheduled while the
  clock was fake, not only what the controller under test scheduled. In `controller.test.ts` these
  cases ran after several others that leave relay controllers alive, each with a real 1s `GET /org`
  retry armed. `advanceTimersByTimeAsync` yields to the real event loop between steps, so on a loaded
  runner one of those *real* timers could fire inside this file's fake window, fail its refresh, and
  arm its next retry on **this** clock. That was the macOS nightly's "expected 8 to be 0": a 1.5s
  real stall inserted into the fake window reproduced it on every run (6 strays), and every stray
  timer's stack ended in another controller's `scheduleOrgRetry` - these cases disable their own.
  Chasing it also found a real leak of the same shape in the product, fixed in `refreshOrgTree` and
  pinned in `controller.test.ts`: a `GET /org` that failed after its connection was torn down armed a
  retry for that connection.

  A test file is its own process here (`pool: "forks"`), so in this file the count is the count of
  timers **these** cases armed - which is what the assertions mean, and why they are kept rather than
  loosened. Two things keep that true; keep them true when adding a case:
  - every case installs the fake clock **before** it builds a controller and uninstalls it after, so
    nothing in this file ever holds a real timer that could fire in a neighbour's fake window;
  - a timer count stays backed by a behavioural assertion on the case's own `fetch` (a dial is a
    request), which no other controller can reach.
*/

function fakeEngine(): Engineish {
  const handlers = new Set<(e: DaemonEventMsg) => void>();
  const sent: ClientCommandMsg[] = [];
  const connectWithCalls: SessionTransport[] = [];
  return {
    sent,
    connectWithCalls,
    async connect() {},
    async connectWith(transport: SessionTransport) { connectWithCalls.push(transport); },
    async disconnect() {},
    send: (c: ClientCommandMsg) => { sent.push(c); return true; },
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => true,
    onEvent: (h: (e: DaemonEventMsg) => void) => { handlers.add(h); return () => handlers.delete(h); },
    status: () => "connected",
    transportInfo: () => undefined,
    fire: (e: DaemonEventMsg) => { for (const h of [...handlers]) h(e); },
  };
}

interface Engineish {
  sent: ClientCommandMsg[];
  connectWithCalls: SessionTransport[];
  connect: (url: string) => Promise<void>;
  connectWith: (transport: SessionTransport) => Promise<void>;
  disconnect: () => Promise<void>;
  send: (c: ClientCommandMsg) => boolean;
  sendBinary: () => boolean;
  onBinary: () => () => void;
  canReceiveBinary: () => boolean;
  onEvent: (h: (e: DaemonEventMsg) => void) => () => void;
  status: () => "connected";
  transportInfo: () => undefined;
  fire: (e: DaemonEventMsg) => void;
}

function activateRelayServer(store: ReturnType<typeof createSessionStore>) {
  const keyPair = generateSigningKeyPair();
  const server = {
    serverId: "http://relay.test#u-1",
    relayUrl: "http://relay.test",
    userId: "u-1",
    publicKey: keyPair.publicKey,
    secretKey: keyPair.secretKey,
    displayName: "Yihao",
  };
  store.getState().addServer(server);
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });
  return server;
}

/**
 * An unreachable machine in a fan-out used to be dialled in a hot loop: the pool swallowed the
 * failure, so nothing recorded it, and `reconcileFanout` is subscribed to **every** store update -
 * transcript lines included. One HTTP challenge + verify per streamed token, for as long as an
 * agent kept talking, while the machine's row showed a green "online" dot.
 *
 * The dials here are real ones through the real pool: the only fake is the relay's `fetch`, which
 * is what `RelayTransportClient.connect()` reaches first.
 */
describe("an unreachable machine in the fan-out", () => {
  const machine = (online: boolean) => ([{
    machineId: "m-1", name: "dev-box", online, lastSeenAt: "2026-06-14T00:00:00.000Z", capabilities: [],
  }]);

  /**
   * A relay that refuses everything. Counting *fetches* is what makes "was it dialled again"
   * measurable: `RelayTransportClient.connect()` asks for `/auth/challenge` before it touches a
   * socket, so a refused challenge is a whole failed dial with nothing else set up.
   *
   * The number is compared as a **delta**, never as an absolute: `connectRelayFanoutActive` also
   * refreshes the org tree, which authenticates over the same two endpoints.
   */
  function refusingRelay() {
    return vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }));
  }

  async function fanoutWithRefusedMachine() {
    const store = createSessionStore();
    activateRelayServer(store);
    const engine = fakeEngine();
    const fetchImpl = refusingRelay();
    const controller = createController(store, engine, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      reconnect: { enabled: false },
      // The subject here is the dial re-arm, and `refusingRelay` refuses `GET /org` too. Its own
      // retry would add fetches and timers to a clock these cases count exactly.
      orgRetry: { enabled: false },
    });
    await controller.connectRelayFanout();
    store.getState().setMachines(machine(true));
    // The dial is several awaits deep (challenge, verify); settle it without moving the clock.
    await vi.advanceTimersByTimeAsync(0);
    const requests = () => fetchImpl.mock.calls.length;
    return { store, engine, controller, requests };
  }

  /** A transcript line - the store update the reconciler used to re-dial on. */
  function transcriptLine(engine: ReturnType<typeof fakeEngine>, seq: number): void {
    engine.fire({
      type: "session.event",
      sessionId: "s-1",
      seq,
      ts: "2026-06-14T00:00:00.000Z",
      event: { kind: "assistant_text", data: { text: `token ${seq}` } },
    });
  }

  it("is dialled once per backoff window rather than once per store update", async () => {
    vi.useFakeTimers();
    try {
      const { store, engine, controller, requests } = await fanoutWithRefusedMachine();

      expect(store.getState().machineDialFailures.get("m-1")).toMatchObject({
        machineId: "m-1",
        attempts: 1,
        reason: "relay connect failed: relay auth failed: relay challenge failed: 503",
      });

      const quiet = requests();
      for (let seq = 1; seq <= 10; seq += 1) transcriptLine(engine, seq);
      await vi.advanceTimersByTimeAsync(0);
      expect(requests()).toBe(quiet);
      expect(store.getState().machineDialFailures.get("m-1")!.attempts).toBe(1);

      // The window closes, and the retry happens on its own - no store traffic at all.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(requests()).toBeGreaterThan(quiet);
      expect(store.getState().machineDialFailures.get("m-1")!.attempts).toBe(2);

      // ...and the second window is twice as long, so ten more lines still cost nothing.
      const second = requests();
      for (let seq = 11; seq <= 20; seq += 1) transcriptLine(engine, seq);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(requests()).toBe(second);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.getState().machineDialFailures.get("m-1")!.attempts).toBe(3);

      controller.dispose?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps retrying a second machine whose window closes later", async () => {
    // One timer at the earliest deadline is right; leaving it at that is not. When the first
    // machine's window expires the second one's is still open, `addMachine` declines it silently,
    // and nothing re-armed its deadline - so it was retried only if unrelated store traffic
    // happened to arrive, which is the defect this whole item is about.
    vi.useFakeTimers();
    try {
      const { store, controller } = await fanoutWithRefusedMachine();
      // A second machine, half a window later, so the two deadlines cannot coincide.
      await vi.advanceTimersByTimeAsync(500);
      store.getState().setMachines([...machine(true), {
        machineId: "m-2", name: "laptop", online: true, lastSeenAt: "2026-06-14T00:00:00.000Z", capabilities: [],
      }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().machineDialFailures.get("m-2")!.attempts).toBe(1);

      // m-1's window closes at 1000, m-2's at 1500. No store traffic from here on.
      await vi.advanceTimersByTimeAsync(500);
      expect(store.getState().machineDialFailures.get("m-1")!.attempts).toBe(2);
      expect(store.getState().machineDialFailures.get("m-2")!.attempts).toBe(1);

      await vi.advanceTimersByTimeAsync(500);
      expect(store.getState().machineDialFailures.get("m-2")!.attempts).toBe(2);

      controller.dispose?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it("arms nothing while a retry dial is still in flight", async () => {
    // The re-arm looks at the pool's windows, and a machine being dialled right now still holds
    // the window that has just expired. Including it would schedule a timer for a moment already
    // past: it fires at once, finds the dial in flight, declines, and re-arms - a zero-delay loop
    // for as long as the network takes. The in-flight dial reports its own next window instead.
    vi.useFakeTimers();
    try {
      const store = createSessionStore();
      activateRelayServer(store);
      const engine = fakeEngine();
      let calls = 0;
      const fetchImpl = vi.fn(async () => {
        calls += 1;
        /*
          The pool's dial and the org-tree refresh coalesce onto one shared singleflight auth
          handshake, followed by the access fetch; both fail. The third can only be the retry dial
          -- it is armed by a timer that fires after the initial calls have settled -- and it never
          answers.

          Counted rather than matched on the url because every one of them opens with
          `/auth/challenge`, so the request line does not say which caller it belongs to.
        */
        if (calls <= 2) return { ok: false, status: 503, json: async () => ({}) };
        return new Promise(() => {});
      });
      const controller = createController(store, engine, {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        reconnect: { enabled: false },
        // Same reason: the third call has to be the retry dial, so the org tree must not be
        // asking again on a timer of its own.
        orgRetry: { enabled: false },
      });
      await controller.connectRelayFanout();
      store.getState().setMachines(machine(true));
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().machineDialFailures.get("m-1")!.attempts).toBe(1);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(calls).toBe(3);
      /*
        Two timers, and both are the in-flight dial's own deadlines rather than a re-arm:
        `RelayWsSocket`'s connect deadline (`CONNECT_TIMEOUT_MS`) and `withRequestTimeout`'s
        HTTP request deadline (which is cleared once the response starts).

        A dial that never answers legitimately holds those two — which is what this whole case
        is about, from the other side. The assertion that carries the intent is the second one:
        crossing the retry window produces no dial beyond the retry. It stops short of either
        deadline deliberately, because firing *that* would fail the hung dial and schedule a
        retry, which is correct behaviour and a different test.
      */
      expect(vi.getTimerCount()).toBe(2);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(calls).toBe(3);

      controller.dispose?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops being marked unreachable when the machine leaves the pool", async () => {
    vi.useFakeTimers();
    try {
      const { store, controller } = await fanoutWithRefusedMachine();
      expect(store.getState().machineDialFailures.has("m-1")).toBe(true);

      // The registry says it went offline, which is the reconciler's cue to drop it. Holding the
      // mark would leave a machine that is simply gone drawn as one we cannot reach.
      store.getState().setMachines(machine(false));
      await vi.advanceTimersByTimeAsync(0);

      expect(store.getState().machineDialFailures.has("m-1")).toBe(false);

      controller.dispose?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets the unreachable set, and stops retrying, when the pool is let go", async () => {
    vi.useFakeTimers();
    try {
      const { store, controller, requests } = await fanoutWithRefusedMachine();
      expect(store.getState().machineDialFailures.has("m-1")).toBe(true);

      await controller.disconnect();

      expect(store.getState().machineDialFailures.size).toBe(0);
      // Nothing is left armed either: a retry timer for a pool that no longer exists is a wake-up
      // this controller cannot use, and it outlives the connection that scheduled it.
      expect(vi.getTimerCount()).toBe(0);
      const settled = requests();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests()).toBe(settled);
    } finally {
      vi.useRealTimers();
    }
  });
});

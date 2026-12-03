import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { MachineInfo, RegistryEvent } from "@cadre/protocol";
import { RelayCredentialRefusedError } from "@cadre/transport/client";
import { createRelayRegistry, type RelayRegistryOptions } from "./registry.js";

const identity = { userId: "u-1", publicKey: "pk", secretKey: "A".repeat(88) };
const machineRow = {
  machineId: "m-1",
  name: "dev-box",
  online: true,
  lastSeenAt: "2026-01-01T00:00:00.000Z",
};

type Recorded = { url: string; init?: RequestInit };

function headerOf(init: RequestInit | undefined, name: string): string | undefined {
  return (init?.headers as Record<string, string> | undefined)?.[name];
}

function bodyOf(init: RequestInit | undefined): unknown {
  return init?.body === undefined ? undefined : JSON.parse(String(init.body));
}

/** Fake relay + socket wiring; `overrides` tweak individual responses per test. */
function harness(overrides: {
  challenge?: () => { ok: boolean; status?: number; json?: () => Promise<unknown> };
  verify?: () => { ok: boolean; status?: number; json?: () => Promise<unknown> };
  machines?: () => { ok: boolean; status?: number; json?: () => Promise<unknown> };
  retry?: { attempts?: number; baseMs?: number; maxMs?: number };
  sleepImpl?: (ms: number) => Promise<void>;
} = {}) {
  const requests: Recorded[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    if (url.endsWith("/auth/challenge")) {
      return overrides.challenge?.() ?? { ok: true, status: 200, json: async () => ({ challengeId: "c", nonce: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" }) };
    }
    if (url.endsWith("/auth/verify")) {
      return (
        overrides.verify?.() ??
        { ok: true, status: 200, json: async () => ({ token: "tok", principal: { kind: "user", id: "u-1" } }) }
      );
    }
    if (url.endsWith("/machines")) {
      return overrides.machines?.() ?? { ok: true, status: 200, json: async () => [machineRow] };
    }
    throw new Error(`unexpected ${url}`);
  });
  // The backoff is recorded rather than waited out: every test here would otherwise pay the real
  // schedule, and the delays are part of what the retry tests assert.
  const sleeps: number[] = [];
  const sleepImpl = async (ms: number) => {
    sleeps.push(ms);
  };
  const socket = Object.assign(new EventEmitter(), { disconnect: vi.fn() });
  const socketFactory = vi.fn((_url: string, _getToken: () => Promise<string>) => socket as never);
  const signImpl = vi.fn((nonceB64: string) => `sig(${nonceB64})`);
  const machineBatches: MachineInfo[][] = [];
  const registryEvents: RegistryEvent[] = [];
  const reachability: string[] = [];
  const refused: RelayCredentialRefusedError[] = [];
  const registry = createRelayRegistry({
    relayUrl: "http://relay.test",
    identity,
    onMachines: (machines) => machineBatches.push(machines),
    onRegistryEvent: (event) => registryEvents.push(event),
    onReachability: (state) => reachability.push(state),
    onRefused: (error) => refused.push(error),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    socketFactory: socketFactory as unknown as RelayRegistryOptions["socketFactory"],
    signImpl,
    sleepImpl: overrides.sleepImpl ?? sleepImpl,
    retry: overrides.retry,
  });
  const requestTo = (suffix: string) => requests.find((entry) => entry.url.endsWith(suffix));
  const countOf = (suffix: string) => requests.filter((entry) => entry.url.endsWith(suffix)).length;
  return { registry, requests, requestTo, countOf, socket, socketFactory, signImpl, machineBatches, registryEvents, sleeps, reachability, refused };
}

describe("relay registry client", () => {
  it("posts its public key, signs the returned nonce, and bears the issued token", async () => {
    const h = harness();

    await h.registry.start();

    const challenge = h.requestTo("/auth/challenge");
    expect(challenge?.url).toBe("http://relay.test/auth/challenge");
    expect(challenge?.init?.method).toBe("POST");
    expect(bodyOf(challenge?.init)).toEqual({ publicKey: identity.publicKey });

    // The signature must cover the nonce the relay just issued, made with our secret key.
    expect(h.signImpl).toHaveBeenCalledWith("//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=", identity.secretKey);
    const verify = h.requestTo("/auth/verify");
    expect(verify?.url).toBe("http://relay.test/auth/verify");
    expect(verify?.init?.method).toBe("POST");
    expect(bodyOf(verify?.init)).toEqual({ challengeId: "c", signature: "sig(//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=)" });

    const machines = h.requestTo("/machines");
    expect(machines?.url).toBe("http://relay.test/machines");
    expect(headerOf(machines?.init, "authorization")).toBe("Bearer tok");

    // The socket is handed the relay origin and a *minting function*, not a token: on the raw
    // protocol the credential rides the `hello` envelope, and a connection that outlives its first
    // token has to be able to mint another. The security property asserted here is unchanged —
    // what reaches the socket is the token this exchange issued.
    expect(h.socketFactory).toHaveBeenCalledWith("http://relay.test", expect.any(Function));
    const getToken = h.socketFactory.mock.calls[0]![1] as unknown as () => Promise<string>;
    await expect(getToken()).resolves.toBe("tok");
  });

  it("re-mints a token per attempt after spending the one the machine list used", async () => {
    const h = harness();
    await h.registry.start();
    const getToken = h.socketFactory.mock.calls[0]![1] as unknown as () => Promise<string>;

    const challengesBefore = h.requests.filter((entry) => entry.url.endsWith("/auth/challenge")).length;
    await getToken(); // the first call spends the already-minted token: no new exchange
    expect(h.requests.filter((entry) => entry.url.endsWith("/auth/challenge"))).toHaveLength(challengesBefore);

    // Every attempt after that authenticates again, which is what lets a reconnect outlive the
    // lifetime of the token the app started with.
    await expect(getToken()).resolves.toBe("tok");
    expect(h.requests.filter((entry) => entry.url.endsWith("/auth/challenge")).length).toBe(challengesBefore + 1);
  });

  it("delivers the parsed machine list to onMachines", async () => {
    const h = harness();

    await h.registry.start();

    expect(h.machineBatches).toEqual([[{ ...machineRow, capabilities: [] }]]);
  });

  it("drops machine rows that fail schema validation", async () => {
    const h = harness({
      machines: () => ({ ok: true, status: 200, json: async () => [machineRow, { machineId: "m-2" }] }),
    });

    await h.registry.start();

    expect(h.machineBatches).toEqual([[{ ...machineRow, capabilities: [] }]]);
  });

  it("forwards valid registry events and ignores malformed ones", async () => {
    const h = harness();
    await h.registry.start();

    h.socket.emit("registry", { type: "registry.machine.offline", machineId: "m-1" });
    h.socket.emit("registry", { type: "not.a.registry.event" });

    expect(h.registryEvents).toEqual([{ type: "registry.machine.offline", machineId: "m-1" }]);
  });

  it("disconnects the socket on stop", async () => {
    const h = harness();
    await h.registry.start();

    h.registry.stop();

    expect(h.socket.disconnect).toHaveBeenCalled();
  });

  it("reports a failed challenge with its status and opens no socket", async () => {
    const h = harness({ challenge: () => ({ ok: false, status: 503, json: async () => ({}) }) });

    await expect(h.registry.start()).rejects.toThrow(/relay challenge failed: 503/);
    expect(h.socketFactory).not.toHaveBeenCalled();
    expect(h.requestTo("/machines")).toBeUndefined();
  });

  it("reports a rejected signature with its status and opens no socket", async () => {
    const h = harness({ verify: () => ({ ok: false, status: 401, json: async () => ({}) }) });

    await expect(h.registry.start()).rejects.toThrow(/relay auth failed: 401/);
    expect(h.socketFactory).not.toHaveBeenCalled();
    expect(h.requestTo("/machines")).toBeUndefined();
  });

  /*
   * #203 §F. A revoked device's key is refused for good, by a relay that is plainly reachable. The
   * registry used to spend its four attempts on it, then call the relay offline and report
   * `relay auth failed: 401` - the "Relay network disconnected" bar over a healthy relay, and the
   * wrong sentence under it. Remove the `instanceof RelayCredentialRefusedError` early exit in
   * `start` and this goes red on all three counts.
   */
  it("gives up at once on a revoked device, without calling the relay offline", async () => {
    const h = harness({
      verify: () => ({ ok: false, status: 403, json: async () => ({ error: "device revoked" }) }),
      retry: { attempts: 4 },
    });

    const failure = await h.registry.start().then(() => undefined, (err: unknown) => err);

    expect(failure).toBeInstanceOf(RelayCredentialRefusedError);
    expect((failure as RelayCredentialRefusedError).reason).toBe("device-revoked");
    expect(h.countOf("/auth/challenge")).toBe(1);
    expect(h.sleeps).toEqual([]);
    // Reachable, and said so: the relay answered.
    expect(h.reachability).toEqual(["online"]);
    expect(h.socketFactory).not.toHaveBeenCalled();
  });

  /*
   * Review finding: a refusal that follows an exhausted outage must take the "offline" it left
   * behind down with it, or "Relay network disconnected" stays up over a relay that just answered.
   */
  it("clears an offline left by an earlier outage when the relay then refuses the key", async () => {
    let verifyAnswer: () => { ok: boolean; status: number; json: () => Promise<unknown> } = () => {
      throw new Error("relay unreachable");
    };
    const h = harness({ verify: () => verifyAnswer(), retry: { attempts: 1 } });

    await expect(h.registry.start()).rejects.toThrow(/relay unreachable/);
    expect(h.reachability).toEqual(["offline"]);

    verifyAnswer = () => ({ ok: false, status: 403, json: async () => ({ error: "device revoked" }) });
    await expect(h.registry.start()).rejects.toBeInstanceOf(RelayCredentialRefusedError);
    expect(h.reachability).toEqual(["offline", "online"]);
  });

  /*
   * Review finding: revoked while the live socket was down. The socket stops and emits the typed
   * refusal; the registry must hand it up rather than calling the relay offline.
   */
  it("clears an offline when a refresh is refused, as a start's refusal does", async () => {
    let verifyAnswer: () => { ok: boolean; status: number; json: () => Promise<unknown> } = () => {
      throw new Error("relay unreachable");
    };
    const h = harness({ verify: () => verifyAnswer(), retry: { attempts: 1 } });
    await expect(h.registry.start()).rejects.toThrow(/relay unreachable/);

    verifyAnswer = () => ({ ok: false, status: 403, json: async () => ({ error: "device revoked" }) });
    await expect(h.registry.refresh()).rejects.toBeInstanceOf(RelayCredentialRefusedError);
    expect(h.reachability).toEqual(["offline", "online"]);
  });

  it("hands a refused reconnect up, and does not call the relay offline for it", async () => {
    const h = harness();
    await h.registry.start();

    const refusal = new RelayCredentialRefusedError("device-revoked", "http://relay.test");
    h.socket.emit("connect_error", refusal);

    expect(h.refused).toEqual([refusal]);
    expect(h.reachability).toEqual(["online", "online"]);
    // An ordinary failure is still an outage, and is not handed up as a refusal.
    h.socket.emit("connect_error", new Error("refused"));
    expect(h.refused).toHaveLength(1);
    expect(h.reachability.at(-1)).toBe("offline");
  });

  /*
   * The snapshot is the only thing that fills the roster on a fresh connection - `registry` events
   * describe a change, so a quiet relay never resends it. These four cover the regression that let a
   * single failed fetch leave the app with no machines in it and nothing saying why.
   */
  describe("the opening snapshot", () => {
    it("treats a non-ok machine list as a failure rather than an empty roster", async () => {
      const h = harness({
        machines: () => ({ ok: false, status: 500, json: async () => ({}) }),
        retry: { attempts: 1 },
      });

      await expect(h.registry.start()).rejects.toThrow(/relay machine list failed: 500/);
      // The bug this replaces: `onMachines` was never called and the failure was indistinguishable
      // from a relay with nothing on it.
      expect(h.machineBatches).toEqual([]);
      expect(h.socketFactory).not.toHaveBeenCalled();
    });

    it("retries a failed machine list and delivers the roster once it answers", async () => {
      let calls = 0;
      const h = harness({
        machines: () => {
          calls += 1;
          return calls < 3
            ? { ok: false, status: 503, json: async () => ({}) }
            : { ok: true, status: 200, json: async () => [machineRow] };
        },
      });

      await h.registry.start();

      expect(calls).toBe(3);
      expect(h.machineBatches).toEqual([[{ ...machineRow, capabilities: [] }]]);
      // Backed off between attempts, doubling from the base step.
      expect(h.sleeps).toEqual([500, 1_000]);
      // And the socket still opens, so pushed registry events keep the roster live afterwards.
      expect(h.socketFactory).toHaveBeenCalledTimes(1);
    });

    it("retries a refused handshake too, then rejects once the tries are spent", async () => {
      const h = harness({
        challenge: () => ({ ok: false, status: 503, json: async () => ({}) }),
        retry: { attempts: 3 },
      });

      await expect(h.registry.start()).rejects.toThrow(/relay challenge failed: 503/);

      expect(h.countOf("/auth/challenge")).toBe(3);
      expect(h.sleeps).toEqual([500, 1_000]);
      expect(h.socketFactory).not.toHaveBeenCalled();
    });

    it("abandons a retry that is still waiting when the registry is stopped", async () => {
      let calls = 0;
      const h = harness({
        machines: () => {
          calls += 1;
          // Stop lands while the first backoff is being awaited, as an unmount would.
          h.registry.stop();
          return { ok: false, status: 503, json: async () => ({}) };
        },
      });

      await h.registry.start();

      expect(calls).toBe(1);
      expect(h.machineBatches).toEqual([]);
      expect(h.socketFactory).not.toHaveBeenCalled();
    });

    it("supersedes the socket a previous start opened rather than adding a second", async () => {
      // The Retry offered beside the machine-list notice calls `start` again, and it can be pressed
      // twice. Both loops ran to the end and each opened a socket, while only the last was
      // remembered - so the earlier one stayed connected past `stop`, delivering registry events
      // that nothing could ever disconnect.
      const h = harness();

      await h.registry.start();
      await h.registry.start();

      expect(h.socketFactory).toHaveBeenCalledTimes(2);
      expect(h.socket.disconnect).toHaveBeenCalledTimes(1);

      // ...and the survivor is the one `stop` knows about.
      h.registry.stop();
      expect(h.socket.disconnect).toHaveBeenCalledTimes(2);
    });
  });

  /*
   * Asking again, which nothing could do until #546: `start` ran once per server, the socket carries
   * only *changes*, and the relay never sends a change to somebody who was not entitled to hear it.
   * So the roster a first-time joiner saw was the roster of the workspaces they belonged to at boot
   * — none — with their own machine missing and everybody else's rendered as a bare id.
   */
  describe("refreshing the roster", () => {
    it("fetches the snapshot again and republishes it, leaving the socket alone", async () => {
      let calls = 0;
      const h = harness({
        machines: () => {
          calls += 1;
          return calls === 1
            ? { ok: true, status: 200, json: async () => [] }
            : { ok: true, status: 200, json: async () => [machineRow] };
        },
      });
      await h.registry.start();
      expect(h.machineBatches).toEqual([[]]);

      await h.registry.refresh();

      expect(h.machineBatches).toEqual([[], [{ ...machineRow, capabilities: [] }]]);
      // One socket, still the one `start` opened: a refresh that re-ran `start` would tear down a
      // working event stream to answer a question that needs one GET.
      expect(h.socketFactory).toHaveBeenCalledTimes(1);
      expect(h.socket.disconnect).not.toHaveBeenCalled();
    });

    it("rejects rather than emptying the roster when the relay refuses", async () => {
      let calls = 0;
      const h = harness({
        machines: () => {
          calls += 1;
          return calls === 1
            ? { ok: true, status: 200, json: async () => [machineRow] }
            : { ok: false, status: 500, json: async () => ({}) };
        },
      });
      await h.registry.start();

      await expect(h.registry.refresh()).rejects.toThrow(/relay machine list failed: 500/);
      // The roster it already had is still the best answer available, so nothing was published over
      // it. The rejection is what puts the notice up.
      expect(h.machineBatches).toEqual([[{ ...machineRow, capabilities: [] }]]);
    });

    /*
     * Joining a workspace and enrolling this machine are one click apart and both ask, so two
     * refreshes in flight is the ordinary case rather than a contrived one. The older answer landing
     * second used to win, which puts the machine just enrolled back out of sight - the very defect
     * `refresh` exists to fix, reintroduced by its own concurrency.
     */
    it("lets the newest refresh win, whatever order the answers arrive in", async () => {
      const gates: (() => void)[] = [];
      let calls = 0;
      const h = harness({
        machines: () => {
          calls += 1;
          if (calls === 1) return { ok: true, status: 200, json: async () => [] };
          const which = calls;
          return {
            ok: true,
            status: 200,
            // Held until the test releases it, so the second request can answer first.
            json: () => new Promise<unknown>((resolve) => {
              gates.push(() => resolve(which === 2 ? [] : [machineRow]));
            }),
          };
        },
      });
      await h.registry.start();

      const first = h.registry.refresh();
      const second = h.registry.refresh();
      await vi.waitFor(() => expect(gates).toHaveLength(2));
      // The newer answer lands first, the older one second.
      gates[1]!();
      gates[0]!();
      await Promise.all([first, second]);

      expect(h.machineBatches).toEqual([[], [{ ...machineRow, capabilities: [] }]]);
    });

    it("publishes nothing when the registry is stopped while it is away", async () => {
      const h = harness();
      await h.registry.start();
      const before = h.machineBatches.length;

      const pending = h.registry.refresh();
      h.registry.stop();
      await pending;

      expect(h.machineBatches).toHaveLength(before);
    });
  });

  /**
   * Whether the relay can be reached, which this component is the authority on because it is the
   * only per-relay thing holding both halves of the answer: an HTTP snapshot that either lands or
   * exhausts its retries, and a long-lived socket whose own redial reports coming back.
   */
  describe("reachability", () => {
    it("reports online once the opening snapshot lands", async () => {
      const h = harness();
      await h.registry.start();
      expect(h.reachability).toEqual(["online"]);
    });

    it("reports offline when every snapshot attempt fails", async () => {
      const h = harness({ machines: () => ({ ok: false, status: 500 }), retry: { attempts: 2 } });
      await expect(h.registry.start()).rejects.toThrow(/machine list failed/);
      // Once, on the last attempt - not once per attempt. A retry in progress is not yet an outage.
      expect(h.reachability).toEqual(["offline"]);
    });

    it("reports offline when the handshake itself fails", async () => {
      const h = harness({ challenge: () => ({ ok: false, status: 503 }), retry: { attempts: 1 } });
      await expect(h.registry.start()).rejects.toThrow();
      expect(h.reachability).toEqual(["offline"]);
    });

    it("follows the event socket down and back up", async () => {
      const h = harness();
      await h.registry.start();
      expect(h.reachability).toEqual(["online"]);
      h.socket.emit("disconnect", "transport close");
      expect(h.reachability).toEqual(["online", "offline"]);
      // The socket re-mints a token per attempt, so recovery rides its own redial - there is no
      // second probe and nothing polls.
      h.socket.emit("connect");
      expect(h.reachability).toEqual(["online", "offline", "online"]);
    });

    it("treats a failed socket connect as offline", async () => {
      const h = harness();
      await h.registry.start();
      h.socket.emit("connect_error", new Error("refused"));
      expect(h.reachability).toEqual(["online", "offline"]);
    });

    it("reports online again from a successful refresh", async () => {
      const h = harness();
      await h.registry.start();
      h.socket.emit("disconnect", "transport close");
      await h.registry.refresh();
      expect(h.reachability).toEqual(["online", "offline", "online"]);
    });

    /**
     * **A boot whose snapshot never landed has no socket, so a recovery through `refresh` must open
     * one.**
     *
     * `openSocket` sits on `start`'s success path only. Four failed attempts therefore leave no
     * socket at all — which makes `refresh` (the Retry) the only way back, and left a client that
     * recovered through it permanently deaf to registry events. Worse: with no socket nothing can
     * emit `disconnect`, so reachability was pinned at `online` and the bar could never return on a
     * second outage. Raised by an independent review.
     */
    it("opens the event socket when a refresh is the thing that got through", async () => {
      let ok = false;
      const h = harness({
        machines: () => (ok ? { ok: true, status: 200, json: async () => [machineRow] } : { ok: false, status: 500 }),
        retry: { attempts: 1 },
      });
      await expect(h.registry.start()).rejects.toThrow();
      // The whole of the defect, stated as its cause: nothing to hear events on.
      expect(h.socketFactory).not.toHaveBeenCalled();

      ok = true;
      await h.registry.refresh();
      expect(h.socketFactory).toHaveBeenCalledTimes(1);
      // And the socket is live, so a second outage can be reported.
      h.socket.emit("disconnect", "transport close");
      expect(h.reachability.at(-1)).toBe("offline");
    });

    /**
     * **A reconnected socket has missed every change**, so it has to re-ask.
     *
     * The socket carries changes rather than the roster, so a machine enrolled or removed during the
     * outage produced an event addressed to a connection that no longer existed — and nothing else
     * asks again (`refresh`'s other callers are a workspace join and an enrolment). It is also what
     * re-confirms the rows as live, which is what lets the snapshot writer resume.
     */
    it("re-asks for the roster when its socket comes back, but not on the first connect", async () => {
      const h = harness();
      await h.registry.start();
      const afterStart = h.countOf("/machines");
      // The first `connect` is the one `start` just fetched for; asking again would double every boot.
      h.socket.emit("connect");
      expect(h.countOf("/machines")).toBe(afterStart);

      h.socket.emit("disconnect", "transport close");
      h.socket.emit("connect");
      await vi.waitFor(() => expect(h.countOf("/machines")).toBe(afterStart + 1));
      expect(h.machineBatches.length).toBeGreaterThan(1);
    });

    it("survives a failed re-ask rather than rejecting into a socket handler", async () => {
      let ok = true;
      const h = harness({ machines: () => (ok ? { ok: true, status: 200, json: async () => [machineRow] } : { ok: false, status: 500 }) });
      await h.registry.start();
      ok = false;
      h.socket.emit("disconnect", "transport close");
      h.socket.emit("connect");
      // The roster it has is still the best answer available; there is nobody to reject to.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(h.reachability.at(-1)).toBe("online");
    });

    it("leaves a live socket alone on refresh, rather than doubling every event", async () => {
      const h = harness();
      await h.registry.start();
      expect(h.socketFactory).toHaveBeenCalledTimes(1);
      await h.registry.refresh();
      // One registry, one socket: re-dialling would deliver every registry event twice.
      expect(h.socketFactory).toHaveBeenCalledTimes(1);
    });

    it("says nothing once stopped, so a dead registry cannot report on a relay nobody is on", async () => {
      const h = harness();
      await h.registry.start();
      h.registry.stop();
      const before = h.reachability.length;
      // The socket object outlives `stop` in this fake; a real one is disconnected. Either way a
      // superseded registry must not publish, or switching relays would have the old one's socket
      // marking the *new* relay offline.
      h.socket.emit("disconnect", "transport close");
      h.socket.emit("registry", { type: "registry.machine.offline", machineId: machineRow.machineId });
      expect(h.reachability).toHaveLength(before);
      expect(h.registryEvents).toEqual([]);
    });

    it("cancels a prior reconnect retry when the socket connects again", async () => {
      const waits: (() => void)[] = [];
      let down = false;
      const h = harness({
        machines: () => down ? { ok: false, status: 500 } : { ok: true, json: async () => [machineRow] },
        sleepImpl: () => new Promise<void>((resolve) => waits.push(resolve)),
      });
      await h.registry.start();
      h.socket.emit("connect");

      down = true;
      h.socket.emit("disconnect");
      h.socket.emit("connect");
      await vi.waitFor(() => expect(waits).toHaveLength(1));

      down = false;
      h.socket.emit("disconnect");
      h.socket.emit("connect");
      await vi.waitFor(() => expect(h.machineBatches).toHaveLength(2));
      const afterRecovery = h.countOf("/machines");
      waits[0]!();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(h.countOf("/machines")).toBe(afterRecovery);
    });
  });

  describe("shared RelayCredentials", () => {
    it("reuses one bearer token across registry start and org tree fetch, and invalidates on 401", async () => {
      const { RelayCredentials } = await import("@cadre/transport/client");
      const { fetchOrgTree } = await import("./org.js");
      let mints = 0;
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const makeJwt = (seq: number) =>
        `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp, seq })).toString("base64url")}.sig`;
      const creds = new RelayCredentials(async () => makeJwt(++mints));

      let orgCalls = 0;
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization");
        if (url.endsWith("/machines")) {
          return { ok: true, status: 200, json: async () => [machineRow] };
        }
        if (url.endsWith("/org")) {
          orgCalls += 1;
          // First org call rejects with 401 to verify invalidation + single retry.
          if (orgCalls === 1 && auth === `Bearer ${makeJwt(1)}`) {
            return { ok: false, status: 401, json: async () => ({ error: "expired" }) };
          }
          return { ok: true, status: 200, json: async () => ({ workspaces: [] }) };
        }
        throw new Error(`unexpected ${url}`);
      });

      const socket = Object.assign(new EventEmitter(), { disconnect: vi.fn() });
      const batches: MachineInfo[][] = [];
      const registry = createRelayRegistry({
        relayUrl: "http://relay.shared.test",
        identity,
        credentials: creds,
        onMachines: (m) => batches.push(m),
        onRegistryEvent: () => undefined,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        socketFactory: (() => socket) as unknown as RelayRegistryOptions["socketFactory"],
      });

      await registry.start();
      expect(mints).toBe(1);
      expect(batches).toHaveLength(1);

      const server = {
        relayUrl: "http://relay.shared.test",
        userId: identity.userId,
        displayName: "User",
        publicKey: identity.publicKey,
        secretKey: identity.secretKey,
      };
      const tree = await fetchOrgTree(server, fetchImpl as unknown as typeof fetch, creds);
      expect(tree).toEqual({ workspaces: [] });
      expect(mints).toBe(2);
      expect(orgCalls).toBe(2);
      registry.stop();
    });
  });
});

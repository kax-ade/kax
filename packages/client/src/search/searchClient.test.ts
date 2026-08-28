import { describe, it, expect, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg, SessionSearchHitMsg } from "@cadre/protocol";
import { createSearchClient, type SearchProgress } from "./searchClient.js";

function fakeWire(options: { status?: () => string } = {}) {
  const sent: ClientCommandMsg[] = [];
  const events = new Set<(event: DaemonEventMsg) => void>();
  const statuses = new Set<(status: string) => void>();
  let failSends: string | undefined;
  let undeliverable = false;
  const wire = {
    sent,
    send(command: ClientCommandMsg) {
      if (failSends !== undefined) throw new Error(failSends);
      // A pool that has no client for the addressed machine returns `false` rather than throwing:
      // nothing is broken, the frame simply had nowhere to go. See `route()` in
      // `@cadre/transport`'s `multi-machine.ts`.
      if (undeliverable) return false;
      sent.push(command);
      return true;
    },
    onEvent(handler: (event: DaemonEventMsg) => void) {
      events.add(handler);
      return () => events.delete(handler);
    },
    onStatusChange(handler: (status: string) => void) {
      statuses.add(handler);
      return () => statuses.delete(handler);
    },
    ...(options.status ? { status: options.status } : {}),
    emit(event: DaemonEventMsg) {
      for (const handler of [...events]) handler(event);
    },
    setStatus(status: string) {
      for (const handler of [...statuses]) handler(status);
    },
    breakSends(message: string) {
      failSends = message;
    },
    /** Report every subsequent send as not delivered, the way an unrouted machine does. */
    dropSends() {
      undeliverable = true;
    },
    /** Deliver again, so a later frame is observable after an undeliverable one. */
    restoreSends() {
      undeliverable = false;
    },
    /** The `session.search` frames only, in order. */
    searches() {
      return sent.filter((command) => command.type === "session.search");
    },
  };
  return wire;
}

function hit(over: Partial<SessionSearchHitMsg> = {}): SessionSearchHitMsg {
  return {
    sessionId: "s-1",
    machineId: "m-1",
    vendor: "claude",
    ts: "2026-08-20T10:00:00.000Z",
    author: "user",
    kind: "user_message",
    has: [],
    excerpt: "deploy the relay",
    ranges: [{ start: 0, len: 6 }],
    score: 1,
    ...over,
  } as SessionSearchHitMsg;
}

function reply(machineId: string, over: Record<string, unknown> = {}): DaemonEventMsg {
  return {
    type: "session.search.result",
    requestId: "",
    machineId,
    hits: [],
    scannedSessions: 0,
    scannedBytes: 0,
    truncated: false,
    ...over,
  } as DaemonEventMsg;
}

const query = { terms: ["deploy"], limit: 50 };

describe("SearchClient.searchOne", () => {
  it("sends the command with its own correlation id and resolves the matching reply", async () => {
    const wire = fakeWire();
    const client = createSearchClient(wire);
    const promise = client.searchOne("m-1", query);
    const command = wire.searches()[0] as { requestId: string; terms: string[] };
    expect(command.terms).toEqual(["deploy"]);
    wire.emit(reply("m-1", { requestId: command.requestId, hits: [hit()] }));
    await expect(promise).resolves.toMatchObject({ hits: [expect.objectContaining({ sessionId: "s-1" })] });
  });

  it("ignores a reply for another request", async () => {
    const wire = fakeWire();
    const client = createSearchClient(wire, { timeoutMs: 20 });
    const promise = client.searchOne("m-1", query);
    wire.emit(reply("m-1", { requestId: "someone-else" }));
    await expect(promise).rejects.toThrow(/did not answer/);
  });

  it("fails rather than settling when the reply names a different machine", async () => {
    const wire = fakeWire();
    const client = createSearchClient(wire);
    const promise = client.searchOne("m-1", query);
    const { requestId } = wire.searches()[0] as { requestId: string };
    wire.emit(reply("m-2", { requestId }));
    await expect(promise).rejects.toThrow(/was answered by "m-2"/);
  });

  it("times out, and cancels so the daemon stops scanning", async () => {
    vi.useFakeTimers();
    try {
      const wire = fakeWire();
      const client = createSearchClient(wire, { timeoutMs: 1_000 });
      const promise = client.searchOne("m-1", query);
      const rejected = expect(promise).rejects.toThrow(/within 1000 ms/);
      vi.advanceTimersByTime(1_000);
      await rejected;
      expect(wire.sent.at(-1)).toMatchObject({ type: "request.cancel" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels on abort", async () => {
    const wire = fakeWire();
    const client = createSearchClient(wire);
    const controller = new AbortController();
    const promise = client.searchOne("m-1", query, { signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toThrow(/cancelled/);
    expect(wire.sent.at(-1)).toMatchObject({ type: "request.cancel" });
  });

  it("refuses up front when there is no connection, sending nothing", async () => {
    const wire = fakeWire({ status: () => "disconnected" });
    const client = createSearchClient(wire);
    await expect(client.searchOne("m-1", query)).rejects.toThrow(/no daemon connection/);
    expect(wire.searches()).toHaveLength(0);
  });

  it("fails a request whose send threw, leaving no timer behind", async () => {
    vi.useFakeTimers();
    try {
      const wire = fakeWire();
      const client = createSearchClient(wire);
      wire.breakSends("socket closed");
      await expect(client.searchOne("m-1", query)).rejects.toThrow(/socket closed/);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails at once when the wire says the search was not delivered", async () => {
    vi.useFakeTimers();
    try {
      const wire = fakeWire();
      const client = createSearchClient(wire);
      wire.dropSends();

      // No timer advance anywhere in this case: the rejection has to be the send's answer, not the
      // deadline's. A machine that has left the pool is a fact already in hand, and spending the
      // full timeout to restate it holds the coverage banner - and every other machine's row with
      // it - for 15 seconds of nothing.
      await expect(client.searchOne("m-gone", query)).rejects.toThrow(/could not be reached/);
      expect(vi.getTimerCount()).toBe(0);

      // And the request left nothing behind in the pending map. Asserted through `dispose`, which
      // cancels everything still in flight: a leaked entry would put a `request.cancel` on a wire
      // that is delivering again, for a search that was never sent in the first place. The timer
      // count above cannot see this - clearing the timer and forgetting the map entry is exactly
      // the half-cleanup a regression would produce.
      wire.restoreSends();
      client.dispose();
      expect(wire.sent.filter((command) => command.type === "request.cancel")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails everything in flight when the connection leaves connected", async () => {
    const wire = fakeWire();
    const client = createSearchClient(wire);
    const promise = client.searchOne("m-1", query);
    wire.setStatus("disconnected");
    await expect(promise).rejects.toThrow(/closed before the search finished/);
  });

  it("fails everything in flight on dispose, and tells the daemons to stop", async () => {
    const wire = fakeWire();
    const client = createSearchClient(wire);
    const promise = client.searchOne("m-1", query);
    client.dispose();
    await expect(promise).rejects.toThrow(/disposed/);
    // Unlike a dropped connection, the wire is still there on dispose - the controller replaces
    // this client while the socket lives - so the scan carries on reading a disk for an answer
    // that now has nowhere to go unless it is called off.
    expect(wire.sent.at(-1)).toMatchObject({ type: "request.cancel" });
  });

  it("does not send a cancel down a connection that has already gone", async () => {
    const wire = fakeWire();
    const client = createSearchClient(wire);
    const promise = client.searchOne("m-1", query);
    wire.setStatus("disconnected");
    await expect(promise).rejects.toThrow(/closed before the search finished/);
    // The socket that carried the request is the socket that left, so there is nothing to cancel
    // on and the daemon has already forgotten what it was asked.
    expect(wire.sent.some((command) => command.type === "request.cancel")).toBe(false);
  });
});

describe("SearchClient.searchAll", () => {
  it("reports each machine as it answers, without waiting for the slowest", async () => {
    const wire = fakeWire();
    const client = createSearchClient(wire);
    const seen: SearchProgress[] = [];
    const promise = client.searchAll(["m-1", "m-2"], query, {
      onProgress: (progress) => seen.push(progress),
    });
    await Promise.resolve();
    const [first, second] = wire.searches() as { requestId: string }[];

    wire.emit(reply("m-2", { requestId: second!.requestId, hits: [hit({ machineId: "m-2" })], scannedSessions: 3 }));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]!.done).toBe(false);
    expect(seen[0]!.hits).toHaveLength(1);

    wire.emit(reply("m-1", { requestId: first!.requestId, hits: [hit()], scannedSessions: 7 }));
    const final = await promise;
    expect(final.done).toBe(true);
    // Machine order, not arrival order: the list must not reshuffle as late replies land.
    expect(final.hits.map((entry) => entry.machineId)).toEqual(["m-1", "m-2"]);
    expect(final.coverage.map((entry) => [entry.machineId, entry.state, entry.scannedSessions])).toEqual([
      ["m-1", "ok", 7],
      ["m-2", "ok", 3],
    ]);
  });

  it("keeps the results of the machines that answered when one fails", async () => {
    vi.useFakeTimers();
    try {
      const wire = fakeWire();
      const client = createSearchClient(wire, { timeoutMs: 500 });
      const promise = client.searchAll(["m-1", "m-dead"], query);
      await Promise.resolve();
      const [first] = wire.searches() as { requestId: string }[];
      wire.emit(reply("m-1", { requestId: first!.requestId, hits: [hit()] }));
      await vi.advanceTimersByTimeAsync(500);
      const final = await promise;
      expect(final.hits).toHaveLength(1);
      expect(final.coverage[1]).toMatchObject({ machineId: "m-dead", state: "failed" });
      expect(final.coverage[1]!.error).toMatch(/did not answer/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a stated refusal as failed coverage rather than a silent empty result", async () => {
    const wire = fakeWire();
    const client = createSearchClient(wire);
    const promise = client.searchAll(["m-1"], query);
    await Promise.resolve();
    const [first] = wire.searches() as { requestId: string }[];
    wire.emit(reply("m-1", { requestId: first!.requestId, error: "search is not supported" }));
    const final = await promise;
    expect(final.coverage[0]).toMatchObject({ state: "failed", error: "search is not supported" });
  });

  it("carries truncation and the continuation cursor through to coverage", async () => {
    const wire = fakeWire();
    const client = createSearchClient(wire);
    const promise = client.searchAll(["m-1"], query);
    await Promise.resolve();
    const [first] = wire.searches() as { requestId: string }[];
    wire.emit(reply("m-1", { requestId: first!.requestId, truncated: true, nextCursor: "12:340" }));
    const final = await promise;
    expect(final.coverage[0]).toMatchObject({ truncated: true, nextCursor: "12:340" });
  });

  it("is done with no machines at all", async () => {
    const client = createSearchClient(fakeWire());
    await expect(client.searchAll([], query)).resolves.toMatchObject({ done: true, hits: [] });
  });
});

import { describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg, PluginCallMsg } from "@cadre/protocol";
import type { Engine, EngineStatus } from "../engine/engine.js";
import {
  PLUGIN_CALL_DISCONNECTED_MESSAGE,
  PLUGIN_CALL_DISPOSED_MESSAGE,
  PLUGIN_CALL_FAILED_MESSAGE,
  PLUGIN_CALL_IDENTITY_MISMATCH_MESSAGE,
  PLUGIN_CALL_NOT_SENT_MESSAGE,
  PLUGIN_CALL_TIMED_OUT_MESSAGE,
  PluginClient,
  type PluginIdentity,
} from "./pluginClient.js";

const IDENTITY: PluginIdentity = {
  machineId: "machine-1",
  sessionId: "session-1",
  pluginId: "cadre.asset-studio",
  contributionId: "studio-service",
  instanceId: "tab-7",
};

/**
 * An `Engine` that records what was sent and lets a test push events and status changes by hand.
 * Hand-written rather than the real engine: this suite is about correlation, and a real transport
 * would only add a socket between the command and the answer it is checking.
 */
function createFakeEngine() {
  const events = new Set<(event: DaemonEventMsg) => void>();
  const statuses = new Set<(status: EngineStatus) => void>();
  const sent: ClientCommandMsg[] = [];
  let sendResult = true;
  const engine: Engine = {
    async connect() {},
    async connectWith() {},
    async disconnect() {},
    send(command) {
      sent.push(command);
      return sendResult;
    },
    onEvent(handler) {
      events.add(handler);
      return () => events.delete(handler);
    },
    sendBinary() {
      return false;
    },
    onBinary() {
      return () => {};
    },
    canReceiveBinary() {
      return false;
    },
    status() {
      return "connected";
    },
    onStatusChange(handler) {
      statuses.add(handler);
      return () => statuses.delete(handler);
    },
    transportInfo() {
      return undefined;
    },
  };
  return {
    engine,
    sent,
    calls: () => sent as PluginCallMsg[],
    emit: (event: DaemonEventMsg) => {
      for (const handler of [...events]) handler(event);
    },
    setStatus: (status: EngineStatus) => {
      for (const handler of [...statuses]) handler(status);
    },
    refuseSends: () => {
      sendResult = false;
    },
    eventHandlerCount: () => events.size,
    statusHandlerCount: () => statuses.size,
  };
}

/** The answer a well-behaved daemon sends back for `call`, echoing the identity verbatim. */
function resultFor(command: PluginCallMsg, result: unknown): DaemonEventMsg {
  return {
    type: "plugin.result",
    requestId: command.requestId,
    context: command.context,
    pluginId: command.pluginId,
    contributionId: command.contributionId,
    ...(command.instanceId === undefined ? {} : { instanceId: command.instanceId }),
    result,
  };
}

describe("PluginClient", () => {
  it("sends exactly one plugin.call and resolves it with the result payload", async () => {
    const fake = createFakeEngine();
    const client = new PluginClient(fake.engine);

    const pending = client.call(IDENTITY, "assets.list", { projectId: "p1" });
    expect(fake.sent).toHaveLength(1);
    const command = fake.calls()[0]!;
    const { requestId } = command;
    expect(typeof requestId).toBe("string");
    expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(command).toEqual({
      type: "plugin.call",
      context: { machineId: "machine-1", sessionId: "session-1" },
      pluginId: "cadre.asset-studio",
      contributionId: "studio-service",
      instanceId: "tab-7",
      method: "assets.list",
      params: { projectId: "p1" },
      requestId,
    });
    expect(client.pendingCount).toBe(1);

    fake.emit(resultFor(command, { assets: ["a", "b"] }));
    await expect(pending).resolves.toEqual({ assets: ["a", "b"] });
    expect(client.pendingCount).toBe(0);
  });

  it("puts no key on the wire for an absent session, instance or params", async () => {
    const fake = createFakeEngine();
    const client = new PluginClient(fake.engine);
    const stateless: PluginIdentity = {
      machineId: "machine-1",
      pluginId: "cadre.asset-studio",
      contributionId: "studio-service",
    };

    const pending = client.call(stateless, "assets.ping");
    const command = fake.calls()[0]!;
    // Keys, not `toEqual`: an explicit `instanceId: undefined` compares equal to an absent one and
    // would sail through, then reach a daemon that sees a *present* field.
    expect(Object.keys(command).sort()).toEqual(["context", "contributionId", "method", "pluginId", "requestId", "type"]);
    expect(Object.keys(command.context)).toEqual(["machineId"]);

    fake.emit(resultFor(command, null));
    await expect(pending).resolves.toBeNull();
  });

  it("settles two concurrent calls independently, answered out of order", async () => {
    const fake = createFakeEngine();
    const client = new PluginClient(fake.engine);

    const first = client.call(IDENTITY, "assets.list");
    const second = client.call(IDENTITY, "assets.get", { id: "a" });
    expect(client.pendingCount).toBe(2);
    const [one, two] = fake.calls();
    expect(one!.requestId).not.toBe(two!.requestId);

    fake.emit(resultFor(two!, "second"));
    await expect(second).resolves.toBe("second");
    expect(client.pendingCount).toBe(1);

    fake.emit(resultFor(one!, "first"));
    await expect(first).resolves.toBe("first");
    expect(client.pendingCount).toBe(0);
  });

  it("ignores an answer whose requestId belongs to nobody", async () => {
    const fake = createFakeEngine();
    const client = new PluginClient(fake.engine);

    const pending = client.call(IDENTITY, "assets.list");
    const command = fake.calls()[0]!;
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });

    fake.emit({ ...resultFor(command, "not yours"), requestId: "some-other-request" } as DaemonEventMsg);
    fake.emit({ ...resultFor(command, "not yours"), requestId: undefined } as DaemonEventMsg);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(client.pendingCount).toBe(1);

    fake.emit(resultFor(command, "mine"));
    await expect(pending).resolves.toBe("mine");
  });

  describe("fail-closed on a forged identity", () => {
    // Each case quotes the live `requestId` and changes exactly one identity field.
    const forgeries: ReadonlyArray<readonly [string, (command: PluginCallMsg) => DaemonEventMsg]> = [
      ["another machine", (c) => ({ ...resultFor(c, "x"), context: { ...c.context, machineId: "machine-2" } } as DaemonEventMsg)],
      ["another session", (c) => ({ ...resultFor(c, "x"), context: { ...c.context, sessionId: "session-2" } } as DaemonEventMsg)],
      ["no session at all", (c) => ({ ...resultFor(c, "x"), context: { machineId: c.context.machineId } } as DaemonEventMsg)],
      ["another plugin", (c) => ({ ...resultFor(c, "x"), pluginId: "other-plugin" } as DaemonEventMsg)],
      ["another contribution", (c) => ({ ...resultFor(c, "x"), contributionId: "other-contribution" } as DaemonEventMsg)],
      ["another instance", (c) => ({ ...resultFor(c, "x"), instanceId: "tab-8" } as DaemonEventMsg)],
      ["no instance at all", (c) => { const e = resultFor(c, "x") as Record<string, unknown>; delete e.instanceId; return e as DaemonEventMsg; }],
    ];

    for (const [name, forge] of forgeries) {
      it(`rejects and clears a plugin.result from ${name}`, async () => {
        const fake = createFakeEngine();
        const client = new PluginClient(fake.engine);
        const pending = client.call(IDENTITY, "assets.list");
        const command = fake.calls()[0]!;

        fake.emit(forge(command));
        await expect(pending).rejects.toThrow(PLUGIN_CALL_IDENTITY_MISMATCH_MESSAGE);
        expect(client.pendingCount).toBe(0);
      });
    }

    it("rejects a plugin.error from a mismatched identity as a mismatch, not as a plugin failure", async () => {
      const fake = createFakeEngine();
      const client = new PluginClient(fake.engine);
      const pending = client.call(IDENTITY, "assets.list");
      const command = fake.calls()[0]!;

      fake.emit({
        type: "plugin.error",
        requestId: command.requestId,
        context: command.context,
        pluginId: "other-plugin",
        contributionId: command.contributionId,
        instanceId: command.instanceId,
        message: "nope",
      });
      await expect(pending).rejects.toThrow(PLUGIN_CALL_IDENTITY_MISMATCH_MESSAGE);
      expect(client.pendingCount).toBe(0);
    });

    it("does not answer a later, matching result for a call a forgery already failed", async () => {
      const fake = createFakeEngine();
      const client = new PluginClient(fake.engine);
      const pending = client.call(IDENTITY, "assets.list");
      const command = fake.calls()[0]!;

      fake.emit({ ...resultFor(command, "x"), pluginId: "other-plugin" } as DaemonEventMsg);
      await expect(pending).rejects.toThrow(PLUGIN_CALL_IDENTITY_MISMATCH_MESSAGE);
      fake.emit(resultFor(command, "too late"));
      expect(client.pendingCount).toBe(0);
      await expect(pending).rejects.toThrow(PLUGIN_CALL_IDENTITY_MISMATCH_MESSAGE);
    });
  });

  it("rejects a plugin.error with the generic message and never the daemon's", async () => {
    const fake = createFakeEngine();
    const client = new PluginClient(fake.engine);
    const pending = client.call(IDENTITY, "assets.list");
    const command = fake.calls()[0]!;
    const leaky = "permission denied reading /Users/someone/.cadre/relay-token: sk-live-abc123";

    fake.emit({
      type: "plugin.error",
      requestId: command.requestId,
      context: command.context,
      pluginId: command.pluginId,
      contributionId: command.contributionId,
      instanceId: command.instanceId,
      message: leaky,
    });

    const error = await pending.then(() => undefined, (e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toBe(PLUGIN_CALL_FAILED_MESSAGE);
    // The whole error, not just its message: a `cause` or an attached field would leak just as far.
    const serialized = `${String(error)} ${JSON.stringify(error, Object.getOwnPropertyNames(error))}`;
    expect(serialized).not.toContain("sk-live-abc123");
    expect(serialized).not.toContain("/Users/someone");
    expect(serialized).not.toContain("relay-token");
    expect(client.pendingCount).toBe(0);
  });

  it("rejects when the transport refuses the send, and keeps nothing pending", async () => {
    const fake = createFakeEngine();
    fake.refuseSends();
    const client = new PluginClient(fake.engine);

    await expect(client.call(IDENTITY, "assets.list")).rejects.toThrow(PLUGIN_CALL_NOT_SENT_MESSAGE);
    expect(client.pendingCount).toBe(0);
  });

  it("rejects on the deadline and forgets the call", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeEngine();
      const client = new PluginClient(fake.engine);
      const pending = client.call(IDENTITY, "assets.list", undefined, 5_000);
      const settled = pending.then(() => "resolved", (e: Error) => e.message);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(client.pendingCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await settled).toBe(PLUGIN_CALL_TIMED_OUT_MESSAGE);
      expect(client.pendingCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the deadline once an answer arrives", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeEngine();
      const client = new PluginClient(fake.engine);
      const pending = client.call(IDENTITY, "assets.list", undefined, 5_000);
      fake.emit(resultFor(fake.calls()[0]!, "in time"));
      await expect(pending).resolves.toBe("in time");

      await vi.advanceTimersByTimeAsync(10_000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails everything in flight when the connection goes away or is replaced", async () => {
    const fake = createFakeEngine();
    const client = new PluginClient(fake.engine);
    const first = client.call(IDENTITY, "assets.list");
    const second = client.call(IDENTITY, "assets.get");

    fake.setStatus("disconnected");
    await expect(first).rejects.toThrow(PLUGIN_CALL_DISCONNECTED_MESSAGE);
    await expect(second).rejects.toThrow(PLUGIN_CALL_DISCONNECTED_MESSAGE);
    expect(client.pendingCount).toBe(0);

    // `connecting` counts too: the engine announces it on every `connectWith`, which is a call's
    // only signal that the socket it was sent on has just been abandoned for a new one.
    const third = client.call(IDENTITY, "assets.list");
    fake.setStatus("connecting");
    await expect(third).rejects.toThrow(PLUGIN_CALL_DISCONNECTED_MESSAGE);
    expect(client.pendingCount).toBe(0);
  });

  it("leaves calls alone while the connection stays connected", async () => {
    const fake = createFakeEngine();
    const client = new PluginClient(fake.engine);
    const pending = client.call(IDENTITY, "assets.list");

    fake.setStatus("connected");
    expect(client.pendingCount).toBe(1);
    fake.emit(resultFor(fake.calls()[0]!, "ok"));
    await expect(pending).resolves.toBe("ok");
  });

  it("fails everything in flight on dispose and refuses later calls", async () => {
    const fake = createFakeEngine();
    const client = new PluginClient(fake.engine);
    const pending = client.call(IDENTITY, "assets.list");

    client.dispose();
    await expect(pending).rejects.toThrow(PLUGIN_CALL_DISPOSED_MESSAGE);
    expect(client.pendingCount).toBe(0);

    await expect(client.call(IDENTITY, "assets.list")).rejects.toThrow(PLUGIN_CALL_DISPOSED_MESSAGE);
    expect(fake.sent).toHaveLength(1); // the refused call never reached the transport
    client.dispose(); // idempotent
  });

  it("subscribes once and unsubscribes both handlers on dispose", () => {
    const fake = createFakeEngine();
    expect(fake.eventHandlerCount()).toBe(0);
    const client = new PluginClient(fake.engine);
    expect(fake.eventHandlerCount()).toBe(1);
    expect(fake.statusHandlerCount()).toBe(1);

    void client.call(IDENTITY, "assets.list").catch(() => {});
    void client.call(IDENTITY, "assets.get").catch(() => {});
    expect(fake.eventHandlerCount()).toBe(1); // per client, never per call

    client.dispose();
    expect(fake.eventHandlerCount()).toBe(0);
    expect(fake.statusHandlerCount()).toBe(0);
    // Nothing routes after teardown, and a late frame is inert rather than a throw.
    expect(() => fake.emit(resultFor(fake.calls()[0]!, "late"))).not.toThrow();
  });

  it("works against an engine with no onStatusChange", async () => {
    const fake = createFakeEngine();
    const { onStatusChange: _omitted, ...rest } = fake.engine;
    const client = new PluginClient(rest as Engine);
    const pending = client.call(IDENTITY, "assets.list");
    fake.emit(resultFor(fake.calls()[0]!, "ok"));
    await expect(pending).resolves.toBe("ok");
    expect(() => client.dispose()).not.toThrow();
  });
});

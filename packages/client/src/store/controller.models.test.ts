import { describe, it, expect, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { createController, versionFor } from "./controller.js";

/**
 * `machine.models.read` / `.write`, the pair machine settings edits a model list through.
 *
 * Its own file rather than a block in `controller.fs.test.ts`, and for a reason that would otherwise
 * be a silent trap: that file's fake `send` is a bare `vi.fn()` and therefore returns `undefined`.
 * These commands check the return value -- `false` means the frame never left -- so they would reject
 * instantly against it, and the test would be measuring the fake.
 */
function makeEngine() {
  const handlers = new Set<(e: any) => void>();
  return {
    // `true`, like the real engine: `false` is reserved for "there is no transport", which one case
    // below asks for explicitly.
    send: vi.fn(() => true),
    onEvent(fn: any) { handlers.add(fn); return () => handlers.delete(fn); },
    sendBinary: vi.fn(() => false),
    onBinary: vi.fn(() => () => {}),
    canReceiveBinary: () => true,
    connect: vi.fn(),
    connectWith: vi.fn(),
    disconnect: vi.fn(),
    transportInfo: () => undefined,
    status: () => "connected" as const,
    emit(e: any) { for (const fn of [...handlers]) fn(e); },
  };
}

function harness(options: { fsTimeoutMs?: number } = {}) {
  const engine = makeEngine();
  const store = createSessionStore();
  const controller = createController(store, engine as any, options);
  /** The last command the controller handed the engine, whatever else subscribed to it. */
  const sent = () => (engine.send.mock.calls.at(-1) as unknown as any[] | undefined)?.[0];
  return { engine, controller, sent, store };
}

/** A roster row, so a result has somewhere to be written. */
function machineRow(machineId: string) {
  return { machineId, name: machineId, online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" };
}

const OPUS = { vendor: "claude" as const, id: "claude-opus-4", label: "Opus 4", source: "vendor" as const };
const CUSTOM = { vendor: "claude" as const, id: "claude-next", label: "claude-next", source: "custom" as const };

describe("controller machine.models", () => {
  it("reads a machine's models over the command and resolves on the matching result", async () => {
    const { controller, engine, sent } = harness();
    const p = controller.readMachineModels("m-1");
    const cmd = sent();
    expect(cmd.type).toBe("machine.models.read");
    // Required on the command so a relay cannot broadcast the write half; asserted on the read too,
    // because both are dispatched by it under fan-out.
    expect(cmd.machineId).toBe("m-1");
    expect(typeof cmd.requestId).toBe("string");
    engine.emit({ type: "machine.models.result", requestId: cmd.requestId, models: [OPUS, CUSTOM] });
    await expect(p).resolves.toEqual({ models: [OPUS, CUSTOM], modelVersions: undefined });
  });

  /*
    The roster is where `useAvailableModels` reads, so an answer that is not written there is a model
    id the composer cannot offer until the next connection re-advertises it -- which is precisely what
    somebody who just added one is about to try.
  */
  it("writes the answer onto the machine's roster row, so the composer can see a new id", async () => {
    const { controller, engine, sent, store } = harness();
    store.getState().setMachines([machineRow("m-1"), machineRow("m-2")]);
    const contextId = store.getState().active.contextId;
    const publishedBefore = store.getState().contexts.get(contextId)!.machines;

    const p = controller.writeMachineModels("m-1", "claude", [{ id: "claude-next" }]);
    engine.emit({ type: "machine.models.result", requestId: sent().requestId, models: [OPUS, CUSTOM] });
    await p;

    expect(store.getState().machines.get("m-1")!.models).toEqual([OPUS, CUSTOM]);
    // Through the context, not only the projection: an implementation that mutated the published Map
    // in place would satisfy the projection assertion and quietly corrupt the source of truth.
    expect(store.getState().contexts.get(contextId)!.machines.get("m-1")!.models).toEqual([OPUS, CUSTOM]);
    expect(publishedBefore.get("m-1")!.models).toBeUndefined();
    // Only the machine that answered. The result carries no machineId, so the one this is keyed on is
    // the request's - and getting that wrong under fan-out would hand one machine another's list.
    expect("models" in store.getState().machines.get("m-2")!).toBe(false);
  });

  /*
    `setMachineModels` takes an id and finds the context, because the caller has an id and not a
    context: the settings modal opens from a row, and under fan-out that row's machine may sit in a
    context other than the active one. Asserted rather than only claimed in a doc comment.
  */
  it("patches a machine held by a context that is not the active one", async () => {
    const { controller, engine, sent, store } = harness();
    const active = store.getState().active.contextId;
    store.getState().setMachines([machineRow("m-here")], active);
    // A second context, made the way the app makes one, left inactive, holding the machine edited.
    store.getState().ensureContextForServer({
      serverId: "other",
      relayUrl: "wss://relay.example",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Other",
    } as never);
    store.getState().setMachines([machineRow("m-elsewhere")], "other" as never);

    const p = controller.writeMachineModels("m-elsewhere", "claude", [{ id: "claude-next" }]);
    engine.emit({ type: "machine.models.result", requestId: sent().requestId, models: [CUSTOM] });
    await p;

    expect(store.getState().contexts.get("other" as never)!.machines.get("m-elsewhere")!.models).toEqual([CUSTOM]);
    expect("models" in store.getState().contexts.get(active)!.machines.get("m-here")!).toBe(false);
  });

  /*
    Correlation settles each promise with its own answer, which is a different question from which
    answer is *newest*. A read issued before a write can land after it, and its snapshot predates the
    write -- so applying it would put the old list back and lose the id just added.
  */
  it("does not let a read that lands late overwrite a newer write", async () => {
    const { controller, engine, store } = harness();
    store.getState().setMachines([machineRow("m-1")]);
    const requestIdOf = (index: number) => (engine.send.mock.calls[index] as unknown as any[])[0].requestId;

    const read = controller.readMachineModels("m-1");
    const write = controller.writeMachineModels("m-1", "claude", [{ id: "claude-next" }]);

    // The write answers first, then the older read.
    engine.emit({ type: "machine.models.result", requestId: requestIdOf(1), models: [OPUS, CUSTOM] });
    engine.emit({ type: "machine.models.result", requestId: requestIdOf(0), models: [OPUS] });
    await Promise.all([read, write]);

    expect(store.getState().machines.get("m-1")!.models).toEqual([OPUS, CUSTOM]);
    // The superseded answer is still a fine reply to the question it was asked.
    await expect(read).resolves.toEqual({ models: [OPUS], modelVersions: undefined });
  });

  it("keeps two machines' concurrent answers on their own rows", async () => {
    const { controller, engine, store } = harness();
    store.getState().setMachines([machineRow("m-1"), machineRow("m-2")]);
    const requestIdOf = (index: number) => (engine.send.mock.calls[index] as unknown as any[])[0].requestId;

    const first = controller.readMachineModels("m-1");
    const second = controller.readMachineModels("m-2");

    // Out of order, so a positional fallback would cross them over.
    engine.emit({ type: "machine.models.result", requestId: requestIdOf(1), models: [CUSTOM] });
    engine.emit({ type: "machine.models.result", requestId: requestIdOf(0), models: [OPUS] });
    await Promise.all([first, second]);

    expect(store.getState().machines.get("m-1")!.models).toEqual([OPUS]);
    expect(store.getState().machines.get("m-2")!.models).toEqual([CUSTOM]);
  });

  it("leaves the roster alone when a result answers nothing this client asked", async () => {
    const { engine, store } = harness();
    store.getState().setMachines([machineRow("m-1")]);

    engine.emit({ type: "machine.models.result", requestId: "not-ours", models: [OPUS] });

    expect("models" in store.getState().machines.get("m-1")!).toBe(false);
  });

  it("writes one vendor's ids as a whole list and resolves with the daemon's answer", async () => {
    const { controller, engine, sent } = harness();
    const p = controller.writeMachineModels("m-1", "gemini", [{ id: "gemini-3-pro" }]);
    const cmd = sent();
    expect(cmd.type).toBe("machine.models.write");
    expect(cmd.machineId).toBe("m-1");
    expect(cmd.vendor).toBe("gemini");
    expect(cmd.ids).toEqual(["gemini-3-pro"]);
    // Deliberately *not* what was sent: the daemon drops a custom id the vendor already reported, so
    // a caller that echoed its own request would render a row the machine does not hold.
    engine.emit({ type: "machine.models.result", requestId: cmd.requestId, models: [OPUS] });
    await expect(p).resolves.toEqual({ models: [OPUS], modelVersions: undefined });
  });

  /*
    #370. The token is how a client says "this replace was computed from *that* list"; without it on
    the frame the daemon writes unconditionally and the second of two editors silently drops the
    first one's addition.
  */
  it("carries the version token a caller was given onto the write", async () => {
    const { controller, engine, sent } = harness();
    const read = controller.readMachineModels("m-1");
    engine.emit({
      type: "machine.models.result",
      requestId: sent().requestId,
      models: [CUSTOM],
      modelVersions: [{ vendor: "claude", version: "v-1" }, { vendor: "codex", version: "v-2" }],
    });
    const snapshot = await read;
    expect(versionFor(snapshot.modelVersions, "claude")).toBe("v-1");

    void controller.writeMachineModels("m-1", "claude", [{ id: "claude-next" }], "v-1");
    expect(sent().expectedVersion).toBe("v-1");
  });

  /*
    A daemon older than the field answers no `modelVersions`, so the caller has no token to send --
    and the key must then be **absent** rather than `undefined`. A JSON round trip turns the second
    into `null`, which fails the daemon's parse of the whole command: the client would report a
    timeout for a frame that arrived and was rejected.
  */
  it("omits the token entirely rather than sending an empty one", async () => {
    const { controller, engine, sent } = harness();
    const read = controller.readMachineModels("m-1");
    engine.emit({ type: "machine.models.result", requestId: sent().requestId, models: [CUSTOM] });
    const snapshot = await read;
    expect(versionFor(snapshot.modelVersions, "claude")).toBeUndefined();

    void controller.writeMachineModels("m-1", "claude", [{ id: "claude-next" }], undefined);
    expect("expectedVersion" in sent()).toBe(false);
    expect(JSON.stringify(sent())).not.toContain("expectedVersion");
  });

  /* The write's own answer is what authorises the next edit; a caller that could not read it back
     would be able to make exactly one conditional change per read. */
  it("hands back the token for the state a write produced", async () => {
    const { controller, engine, sent } = harness();
    const p = controller.writeMachineModels("m-1", "claude", [{ id: "claude-next" }], "v-1");
    engine.emit({
      type: "machine.models.result",
      requestId: sent().requestId,
      models: [CUSTOM],
      modelVersions: [{ vendor: "claude", version: "v-2" }],
    });
    await expect(p).resolves.toEqual({ models: [CUSTOM], modelVersions: [{ vendor: "claude", version: "v-2" }] });
  });

  it("ignores a result that echoes a different request", async () => {
    vi.useFakeTimers();
    try {
      const { controller, engine, sent } = harness({ fsTimeoutMs: 50 });
      const p = controller.readMachineModels("m-1");
      const requestId = sent().requestId;
      // Another client's answer, and under fan-out possibly another *machine's*. Settling on it would
      // hand machine A's list back as machine B's.
      engine.emit({ type: "machine.models.result", requestId: `${requestId}-other`, models: [OPUS] });
      engine.emit({ type: "machine.models.result", models: [CUSTOM] });
      vi.advanceTimersByTime(100);
      await expect(p).rejects.toThrow(/machine\.models\.read m-1 timeout/);
    } finally { vi.useRealTimers(); }
  });

  it("times out rather than hanging when nothing answers", async () => {
    vi.useFakeTimers();
    try {
      const { controller } = harness({ fsTimeoutMs: 50 });
      const p = controller.writeMachineModels("m-1", "claude", []);
      vi.advanceTimersByTime(100);
      // A daemon older than these commands drops what it cannot parse and answers nothing at all, so
      // this is the only thing that tells "not supported here" from "slow".
      await expect(p).rejects.toThrow(/machine\.models\.write m-1 timeout/);
    } finally { vi.useRealTimers(); }
  });

  it("rejects at once when the command could not leave", async () => {
    const { controller, engine } = harness();
    engine.send.mockReturnValue(false);
    // No transport, or no route to that machine under fan-out. Knowable now, so waiting the full
    // timeout to say it would be a spinner in place of an answer we already have.
    await expect(controller.readMachineModels("m-1")).rejects.toThrow(/no connection/);
  });

  it("rejects with the daemon's sentence when a write is refused", async () => {
    const { controller, engine, sent } = harness();
    const p = controller.writeMachineModels("m-1", "claude", [{ id: "x" }]);
    const requestId = sent().requestId;
    // `crates/cadred/src/models.rs` answers a refused write with an error on the `vcs` sentinel
    // carrying the command's id, not with a result. Settling only on the result would spend the whole
    // timeout and then report a *timeout* - the one thing this failure was not.
    engine.emit({
      type: "session.event",
      sessionId: "vcs",
      seq: -1,
      ts: "2026-08-21T00:00:00.000Z",
      requestId,
      event: { kind: "error", data: { message: "only the machine's owner can change which models it offers" } },
    });
    await expect(p).rejects.toThrow(/only the machine's owner/);
  });

  it("does not let a refused models write cancel a pending folder registration", async () => {
    vi.useFakeTimers();
    try {
      const { controller, engine } = harness({ fsTimeoutMs: 50 });
      const add = controller.addDaemonProject("m-1", "/p");
      const addId = (engine.send.mock.calls.at(-1) as unknown as any[])[0].requestId;
      const write = controller.writeMachineModels("m-1", "claude", [{ id: "x" }]);
      const writeId = (engine.send.mock.calls.at(-1) as unknown as any[])[0].requestId;
      // Both refusals arrive on the same `vcs` sentinel. Reading the models one as a version-control
      // failure would run `failAdds`, which with a non-matching id gives up on every pending add.
      engine.emit({
        type: "session.event",
        sessionId: "vcs",
        seq: -1,
        ts: "",
        requestId: writeId,
        event: { kind: "error", data: { message: "owner only" } },
      });
      await expect(write).rejects.toThrow(/owner only/);
      engine.emit({
        type: "project.lifecycle",
        change: "added",
        requestId: addId,
        // `vcs` in full: the controller asks a confirmed project for its worktrees, and reads the
        // isolation capability to decide whether to bother.
        project: {
          projectId: "p-1",
          machineId: "m-1",
          name: "p",
          path: "/p",
          vcs: { kind: "git", refKind: "branch", capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false } },
          defaultRef: "main",
          health: "ok",
        },
      });
      await expect(add).resolves.toMatchObject({ projectId: "p-1" });
    } finally { vi.useRealTimers(); }
  });

  it("does not let an unrelated project.add refusal cancel a models read", async () => {
    vi.useFakeTimers();
    try {
      const { controller, engine, sent } = harness({ fsTimeoutMs: 50 });
      const p = controller.readMachineModels("m-1");
      const requestId = sent().requestId;
      // `failAdds` with no id gives up on every pending *add*. A models read parked in that same map
      // would be cancelled by a folder registration failing at the same instant.
      engine.emit({ type: "session.event", sessionId: "vcs", seq: 0, ts: "", event: { kind: "error", data: { message: "not a repository" } } });
      engine.emit({ type: "machine.models.result", requestId, models: [OPUS] });
      vi.advanceTimersByTime(100);
      await expect(p).resolves.toEqual({ models: [OPUS], modelVersions: undefined });
    } finally { vi.useRealTimers(); }
  });
});

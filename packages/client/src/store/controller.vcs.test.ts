/**
 * `vcs.summary`, `vcs.diff` and `vcs.remote` (#1063) from the client's side of the wire.
 *
 * The daemon's own tests prove what git reports and who may read it; this proves the *plumbing*: that
 * each command goes to the session's machine with a `requestId`, that a reply settles only the
 * request that asked for it, that a carried `error` rejects rather than resolving to an empty
 * repository, and that a machine leaving the pool fails the read instead of hanging it.
 *
 * Its own file for the reason `controller.task-output.test.ts` has one: the fake `send` answers
 * `true`, so what is measured is the command the controller builds rather than the fake's `undefined`.
 */

import { describe, expect, it, vi } from "vitest";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

function makeEngine() {
  const handlers = new Set<(e: any) => void>();
  return {
    send: vi.fn(() => true),
    onEvent(fn: any) {
      handlers.add(fn);
      return () => handlers.delete(fn);
    },
    sendBinary: vi.fn(() => false),
    onBinary: vi.fn(() => () => {}),
    canReceiveBinary: () => true,
    connect: vi.fn(),
    connectWith: vi.fn(),
    disconnect: vi.fn(),
    transportInfo: () => undefined,
    status: () => "connected" as const,
    emit(e: any) {
      for (const fn of [...handlers]) fn(e);
    },
  };
}

function harness(options: { fsTimeoutMs?: number } = {}) {
  const engine = makeEngine();
  const store = createSessionStore();
  const controller = createController(store, engine as any, options);
  const sent = () => (engine.send.mock.calls.at(-1) as unknown as any[] | undefined)?.[0];
  return { engine, controller, sent, store };
}

function seedSession(store: ReturnType<typeof createSessionStore>, sessionId: string, machineId = "m-1") {
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: [
      {
        sessionId,
        machineId,
        vendor: "claude",
        adapterId: "claude-tail",
        cwd: "/repo",
        state: "alive",
        status: "idle",
        lastSeq: 0,
        createdAt: "2026-08-20T10:00:00.000Z",
        modifiedAt: "2026-08-20T10:00:00.000Z",
      } as any,
    ],
  } as any);
}

const REPO = {
  repoName: "gear-cadre",
  root: "/repo",
  branch: "main",
  isWorktree: false,
  commits: [],
  changes: [],
};

describe("controller vcs reads", () => {
  it("gives the opening probe less time than normal index and detail reads", async () => {
    vi.useFakeTimers();
    const { controller, store } = harness();
    try {
      seedSession(store, "s-1");
      const page = expect(controller.readSessionRounds!("s-1", undefined, "recent:", true)).rejects.toThrow("timeout");
      const retry = expect(controller.readSessionRounds!("s-1", undefined, "recent:")).rejects.toThrow("timeout");
      const detail = expect(controller.readSessionRounds!("s-1", "round-1")).rejects.toThrow("timeout");
      let detailTimedOut = false;
      void detail.then(() => { detailTimedOut = true; });
      await vi.advanceTimersByTimeAsync(4_000);
      await page;
      expect(detailTimedOut).toBe(false);
      await vi.advanceTimersByTimeAsync(6_000);
      await Promise.all([retry, detail]);
    } finally {
      controller.dispose?.();
      vi.useRealTimers();
    }
  });

  it("asks the session's own machine for the summary, and resolves on the reply", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");

    const read = controller.readVcsSummary("s-1");
    const cmd = sent();
    expect(cmd).toMatchObject({ type: "vcs.summary", machineId: "m-1", sessionId: "s-1" });
    expect(cmd.requestId).toBeTruthy();

    engine.emit({ type: "vcs.summary.result", requestId: cmd.requestId, machineId: "m-1", sessionId: "s-1", repo: REPO });
    await expect(read).resolves.toMatchObject({ repo: { branch: "main" } });
  });

  it("sends a diff target verbatim, and settles strictly by requestId", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");

    const read = controller.readVcsDiff("s-1", "worktree:src/a b.ts");
    const cmd = sent();
    expect(cmd).toMatchObject({ type: "vcs.diff", sessionId: "s-1", target: "worktree:src/a b.ts" });

    // A reply to another read must not settle this one: the id is the whole of the pairing.
    engine.emit({ type: "vcs.diff.result", requestId: "someone-elses", sessionId: "s-1", target: "commit:abc", files: [] });
    engine.emit({ type: "vcs.diff.result", requestId: cmd.requestId, sessionId: "s-1", target: "worktree:src/a b.ts", files: [] });
    await expect(read).resolves.toMatchObject({ target: "worktree:src/a b.ts" });
  });

  it("puts a byte budget on the wire only when one was asked for", async () => {
    // **Two callers, two shapes, and the difference is the point.** The desktop's Review tab reads a
    // diff with no budget — the daemon's own 512 KiB default, which its transport carries. A plugin
    // reads through the frame bridge, which refuses a result over 64 KiB outright, so it always
    // names one. Neither may accidentally get the other's behaviour: omitting the field is what
    // keeps the desktop's command byte-for-byte what it was before the field existed, so an older
    // daemon and a newer client still agree.
    // **Both reads are settled, not discarded.** `askVcs` arms a ten-second rejection timer per
    // call, so a `void`-ed promise leaves an unhandled rejection waiting to fire at a test that has
    // long since finished — and the timeout only clears on a settled request.
    const bare = harness();
    seedSession(bare.store, "s-1");
    const bareRead = bare.controller.readVcsDiff("s-1", "worktree:a.ts");
    const bareCmd = bare.sent();
    expect(bareCmd).not.toHaveProperty("maxBytes");
    bare.engine.emit({ type: "vcs.diff.result", requestId: bareCmd.requestId, sessionId: "s-1", target: "worktree:a.ts", files: [] });
    await expect(bareRead).resolves.toMatchObject({ target: "worktree:a.ts" });

    const bounded = harness();
    seedSession(bounded.store, "s-2");
    const boundedRead = bounded.controller.readVcsDiff("s-2", "worktree:a.ts", 16 * 1024);
    const boundedCmd = bounded.sent();
    expect(boundedCmd).toMatchObject({ type: "vcs.diff", maxBytes: 16 * 1024 });
    bounded.engine.emit({ type: "vcs.diff.result", requestId: boundedCmd.requestId, sessionId: "s-2", target: "worktree:a.ts", files: [] });
    await expect(boundedRead).resolves.toMatchObject({ target: "worktree:a.ts" });
  });

  /**
   * A refusal is a normal result carrying `error` - the daemon's contract for every session-scoped
   * read - so the client must reject rather than treat it as "a repository with nothing in it".
   * Getting this wrong would draw an empty card over a refusal, which is exactly the kind of quiet
   * lie the whole machine-role gate exists to prevent.
   */
  it("rejects when the daemon refuses, rather than resolving to an empty repository", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");

    const read = controller.readVcsSummary("s-1");
    const cmd = sent();
    engine.emit({
      type: "vcs.summary.result",
      requestId: cmd.requestId,
      sessionId: "s-1",
      error: "this machine is not shared with you",
    });
    await expect(read).rejects.toThrow("this machine is not shared with you");
  });

  it("resolves a not-a-repository answer, which is an answer and not a refusal", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");
    const read = controller.readVcsSummary("s-1");
    const cmd = sent();
    engine.emit({ type: "vcs.summary.result", requestId: cmd.requestId, sessionId: "s-1", notRepo: true });
    await expect(read).resolves.toMatchObject({ notRepo: true });
  });

  it("asks for the remote separately, and carries `unavailable` through", async () => {
    const { controller, engine, sent, store } = harness();
    seedSession(store, "s-1");
    const read = controller.readVcsRemote("s-1");
    const cmd = sent();
    expect(cmd).toMatchObject({ type: "vcs.remote", sessionId: "s-1" });
    engine.emit({
      type: "vcs.remote.result",
      requestId: cmd.requestId,
      sessionId: "s-1",
      github: { owner: "AlayaGear", repo: "gear-cadre" },
      unavailable: "gh is not installed",
    });
    await expect(read).resolves.toMatchObject({ unavailable: "gh is not installed" });
  });

  it("rejects for a session whose machine is not known, without sending anything", async () => {
    const { controller, engine } = harness();
    await expect(controller.readVcsSummary("nobody")).rejects.toThrow("no machine is known");
    expect(engine.send).not.toHaveBeenCalled();
  });

  it("rejects on the deadline when the daemon never answers", async () => {
    vi.useFakeTimers();
    try {
      const { controller, store } = harness({ fsTimeoutMs: 5 });
      seedSession(store, "s-1");
      const read = controller.readVcsSummary("s-1");
      const settled = expect(read).rejects.toThrow(/timeout/);
      vi.advanceTimersByTime(10);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });
});

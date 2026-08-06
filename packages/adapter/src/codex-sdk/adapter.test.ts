import { describe, it, expect } from "vitest";
import { CodexSdkAdapter } from "./adapter.js";
import type { NormalizedEvent } from "../types.js";

// Fake Codex: startThread returns a Thread whose runStreamed yields scripted events.
function fakeCodexFactory(scripts: Record<string, any[]>) {
  const runs: string[] = [];
  const factory = () => ({
    startThread: () => ({
      runStreamed: (prompt: string) => {
        runs.push(prompt);
        const events = scripts[prompt] ?? [];
        return { events: (async function* () { for (const e of events) yield e; })() };
      },
    }),
  });
  return { factory, runs };
}

async function collect(it: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("CodexSdkAdapter", () => {
  it("advertises codex identity without interactive approvals", () => {
    const { factory } = fakeCodexFactory({});
    const a = new CodexSdkAdapter({ createCodex: factory });
    expect(a.id).toBe("codex-sdk");
    expect(a.vendor).toBe("codex");
    expect(a.capabilities.interactiveApprovals).toBe(false);
  });

  it("streams normalized events from the first turn", async () => {
    const { factory } = fakeCodexFactory({
      "go": [{ type: "item.completed", item: { type: "agent_message", text: "done" } }],
    });
    const adapter = new CodexSdkAdapter({ createCodex: factory });
    const session = await adapter.start({ cwd: "/x", args: { prompt: "go" } });
    expect(await collect(session.events)).toEqual([
      { kind: "assistant_text", data: { text: "done" } },
    ]);
  });

  it("respondPermission is a no-op (returns without throwing)", async () => {
    const { factory } = fakeCodexFactory({ "": [] });
    const session = await new CodexSdkAdapter({ createCodex: factory }).start({ cwd: "/x" });
    await expect(session.respondPermission("r", "allow", "once")).resolves.toBeUndefined();
  });
});

describe("CodexSdkAdapter vendorSessionId", () => {
  it("surfaces the native thread id from thread.started", async () => {
    // Thread.id is null until the thread starts, so the id has to come off the stream.
    const factory = () => ({
      startThread: () => ({
        id: null,
        runStreamed: () => ({
          events: (async function* () {
            yield { type: "thread.started", thread_id: "01JTHREADULID" };
            yield { type: "item.completed", item: { type: "agent_message", text: "hi" } };
          })(),
        }),
      }),
    });
    const adapter = new CodexSdkAdapter({ createCodex: factory });
    const session = await adapter.start({ cwd: "/x", args: { prompt: "go" } });
    await collect(session.events);

    // This id names the rollout file the archiver tails.
    expect(session.vendorSessionId).toBe("01JTHREADULID");
  });

  it("prefers the thread's own id when the SDK already knows it", async () => {
    const factory = () => ({
      startThread: () => ({
        id: "01JKNOWN",
        runStreamed: () => ({ events: (async function* () { /* no events */ })() }),
      }),
    });
    const adapter = new CodexSdkAdapter({ createCodex: factory });
    const session = await adapter.start({ cwd: "/x", args: { prompt: "go" } });
    expect(session.vendorSessionId).toBe("01JKNOWN");
  });
});

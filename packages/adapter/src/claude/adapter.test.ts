import { describe, it, expect } from "vitest";
import { ClaudeAdapter } from "./adapter.js";
import type { NormalizedEvent } from "../types.js";

// Minimal fake Query: yields scripted messages, exposes interrupt/close, and
// invokes canUseTool so we can test the permission bridge.
function fakeQuery(messages: any[], opts: { triggerToolUseId?: string } = {}) {
  return ({ options }: any) => {
    const gen = (async function* () {
      if (opts.triggerToolUseId) {
        // Fire a permission request mid-stream; resolves via respondPermission.
        const result = await options.canUseTool("Bash", { command: "rm -rf /" }, {
          toolUseID: opts.triggerToolUseId,
          signal: new AbortController().signal,
        });
        yield { type: "system", subtype: "init" };
        (gen as any).lastPermission = result;
      }
      for (const m of messages) yield m;
    })() as any;
    gen.interrupt = async () => {};
    gen.close = () => {};
    gen.streamInput = async () => {};
    return gen;
  };
}

/** A Query that ends immediately — enough to inspect the options it was constructed with. */
function captureQuery() {
  const gen = (async function* () {})() as any;
  gen.interrupt = async () => {};
  gen.close = () => {};
  return gen;
}

async function collect(it: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("ClaudeAdapter", () => {
  it("advertises identity and interactive approvals", () => {
    const a = new ClaudeAdapter({ query: fakeQuery([]) });
    expect(a.id).toBe("claude");
    expect(a.vendor).toBe("claude");
    expect(a.capabilities.interactiveApprovals).toBe(true);
  });

  it("streams normalized events from the query", async () => {
    const adapter = new ClaudeAdapter({
      query: fakeQuery([
        { type: "assistant", message: { content: [{ type: "text", text: "hi" }] } },
      ]),
    });
    const session = await adapter.start({ cwd: "/x" });
    expect(await collect(session.events)).toEqual([
      { kind: "assistant_text", data: { text: "hi" } },
    ]);
  });

  it("hands the SDK the executable it resolved, so it never has to find one itself", async () => {
    // The shipped bug: the SDK resolves `claude` only from its own pinned platform package, which
    // the engine bundle does not contain. Passing the path is the entire fix.
    let options: any;
    const adapter = new ClaudeAdapter({
      query: (args: any) => {
        options = args.options;
        return captureQuery();
      },
      resolveExecutable: () => "/opt/claude/claude",
    });
    await adapter.start({ cwd: "/x" });
    expect(options.pathToClaudeCodeExecutable).toBe("/opt/claude/claude");
  });

  it("omits the option when no resolver is injected", async () => {
    let options: any;
    await new ClaudeAdapter({
      query: (args: any) => {
        options = args.options;
        return captureQuery();
      },
    }).start({ cwd: "/x" });
    expect(options).not.toHaveProperty("pathToClaudeCodeExecutable");
  });

  it("lets a caller-supplied path win, and does not even run the search when one is given", async () => {
    let options: any;
    let searched = false;
    const adapter = new ClaudeAdapter({
      query: (args: any) => {
        options = args.options;
        return captureQuery();
      },
      // A search that would refuse: a caller who names a path must not be denied a session by it.
      resolveExecutable: () => {
        searched = true;
        throw new Error("Claude Code was not found on PATH");
      },
    });
    await adapter.start({ cwd: "/x", args: { pathToClaudeCodeExecutable: "/tmp/other" } });
    expect(options.pathToClaudeCodeExecutable).toBe("/tmp/other");
    expect(searched).toBe(false);
  });

  it("keeps the resolved path when args carry the key with no value", async () => {
    let options: any;
    await new ClaudeAdapter({
      query: (args: any) => {
        options = args.options;
        return captureQuery();
      },
      resolveExecutable: () => "/opt/claude/claude",
    }).start({ cwd: "/x", args: { pathToClaudeCodeExecutable: undefined } });
    expect(options.pathToClaudeCodeExecutable).toBe("/opt/claude/claude");
  });

  it("emits permission_request and resolves it via respondPermission", async () => {
    const adapter = new ClaudeAdapter({ query: fakeQuery([], { triggerToolUseId: "tu-9" }) });
    const session = await adapter.start({ cwd: "/x" });
    const events: NormalizedEvent[] = [];
    for await (const ev of session.events) {
      events.push(ev);
      if (ev.kind === "permission_request") {
        await session.respondPermission((ev.data as any).requestId, "deny", "once");
      }
    }
    const perm = events.find((e) => e.kind === "permission_request");
    expect(perm?.data).toEqual({ requestId: "tu-9", tool: "Bash", input: { command: "rm -rf /" } });
  });
});

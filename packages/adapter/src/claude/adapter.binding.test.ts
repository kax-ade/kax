import { describe, expect, it, vi } from "vitest";
import { ClaudeAdapter } from "./adapter.js";

/** A Query that ends immediately, so the options it was constructed with can be inspected. */
function captureQuery(extra: Record<string, unknown> = {}) {
  const gen = (async function* () {})() as any;
  gen.interrupt = async () => {};
  gen.close = () => {};
  Object.assign(gen, extra);
  return gen;
}

function adapterCapturing(extra: Record<string, unknown> = {}): { adapter: ClaudeAdapter; options: () => any } {
  let options: any;
  const adapter = new ClaudeAdapter({
    query: (args: any) => {
      options = args.options;
      return captureQuery(extra);
    },
  });
  return { adapter, options: () => options };
}

describe("ClaudeAdapter binding options", () => {
  it("passes the binding's model to the SDK", async () => {
    const { adapter, options } = adapterCapturing();
    await adapter.start({ cwd: "/x", model: "claude-opus-4" });
    expect(options().model).toBe("claude-opus-4");
  });

  it("omits model entirely when the binding names none", async () => {
    const { adapter, options } = adapterCapturing();
    await adapter.start({ cwd: "/x" });
    expect(options()).not.toHaveProperty("model");
  });

  it("merges env over process.env rather than replacing it", async () => {
    // The SDK documents that omitting `env` inherits the parent environment. Handing it a bare
    // { ANTHROPIC_BASE_URL } would strip PATH and the credentials from the subprocess.
    const { adapter, options } = adapterCapturing();
    await adapter.start({ cwd: "/x", env: { ANTHROPIC_BASE_URL: "https://proxy.test" } });
    expect(options().env.ANTHROPIC_BASE_URL).toBe("https://proxy.test");
    expect(options().env.PATH ?? options().env.Path).toBeDefined();
  });

  it("passes per-conversation MCP servers through", async () => {
    const { adapter, options } = adapterCapturing();
    await adapter.start({ cwd: "/x", mcpServers: { fs: { command: "mcp-fs" } } });
    expect(options().mcpServers).toEqual({ fs: { command: "mcp-fs" } });
  });

  it("lets an explicit args key outrank the typed field", async () => {
    // `args` is the escape hatch for anything this layer has not modelled, so it stays the more
    // specific one.
    const { adapter, options } = adapterCapturing();
    await adapter.start({ cwd: "/x", model: "typed", args: { model: "explicit" } });
    expect(options().model).toBe("explicit");
  });
});

describe("ClaudeAdapter.interrupt", () => {
  it("stops the turn in flight without ending the session — §4.2's explicit interrupt", async () => {
    const interrupt = vi.fn(async () => {});
    const { adapter } = adapterCapturing({ interrupt });
    const session = await adapter.start({ cwd: "/x" });
    await session.interrupt!();
    expect(interrupt).toHaveBeenCalled();
    // The session is still usable: interrupt is not stop.
    await expect(session.send("next")).resolves.toBeUndefined();
  });

  it("swallows a rejection from a query with no turn under way", async () => {
    const { adapter } = adapterCapturing({ interrupt: async () => { throw new Error("no turn"); } });
    const session = await adapter.start({ cwd: "/x" });
    await expect(session.interrupt!()).resolves.toBeUndefined();
  });
});

describe("ClaudeAdapter.setModel", () => {
  it("changes the model in place through Query.setModel — the T0 tier", async () => {
    const setModel = vi.fn(async () => {});
    const { adapter } = adapterCapturing({ setModel });
    const session = await adapter.start({ cwd: "/x" });
    await session.setModel!("claude-opus-4");
    expect(setModel).toHaveBeenCalledWith("claude-opus-4");
  });

  it("throws rather than silently doing nothing when the SDK build has no setModel", async () => {
    // The daemon's contract: a T0 that cannot happen becomes a reported T1, never a silent no-op.
    const { adapter } = adapterCapturing();
    const session = await adapter.start({ cwd: "/x" });
    await expect(session.setModel!("claude-opus-4")).rejects.toThrow(/cannot change model in place/);
  });
});

import { describe, expect, it } from "vitest";
import {
  BindingChangedData, McpServerConfig, SpawnArgs, endpointEnv, maxTier, mcpNames, rebindTier,
  redactEndpoint, tierExceeds, type BindingSpec,
} from "./binding.js";
import { ClientCommand } from "./commands.js";
import { EventKind, SessionSummary } from "./events.js";

const sdk: BindingSpec = { vendor: "claude", mode: "sdk" };

describe("rebindTier", () => {
  it("is null when nothing changes, so a no-op rebind is not an error", () => {
    expect(rebindTier(sdk, {}, true)).toBeNull();
    expect(rebindTier({ ...sdk, model: "a" }, { model: "a", mode: "sdk" }, true)).toBeNull();
  });

  it("charges T0 for a model change only when the agent can do it in place", () => {
    expect(rebindTier(sdk, { model: "opus" }, true)).toBe("T0");
    // The portability ledger's "T0 may degrade to T1": no in-place mechanism means a restart, and
    // reporting T0 there would be exactly the silent toggle §4.2 forbids.
    expect(rebindTier(sdk, { model: "opus" }, false)).toBe("T1");
  });

  it("charges T1 for mode, endpoint and MCP-set changes", () => {
    expect(rebindTier(sdk, { mode: "pty" }, true)).toBe("T1");
    expect(rebindTier(sdk, { endpoint: "https://proxy.test" }, true)).toBe("T1");
    expect(rebindTier(sdk, { mcpServers: { fs: { command: "mcp-fs" } } }, true)).toBe("T1");
  });

  it("compares MCP configs when it has them, not just the names", () => {
    // A server whose command or credential was rewritten under the same name needs the restart just
    // as much as a renamed one; name comparison alone would call it unchanged and run nothing.
    const withMcp: BindingSpec = { ...sdk, mcp: ["a", "b"] };
    const servers = { a: { command: "a" }, b: { command: "b" } };
    expect(rebindTier(withMcp, { mcpServers: { b: { command: "b" }, a: { command: "a" } } }, true, servers)).toBeNull();
    expect(rebindTier(withMcp, { mcpServers: { a: { command: "a" }, b: { command: "b2" } } }, true, servers)).toBe("T1");
    expect(rebindTier(withMcp, { mcpServers: { a: { command: "a" } } }, true, servers)).toBe("T1");
  });

  it("assumes changed when it has only names to go on, rather than assuming equal", () => {
    // The expensive answer is the safe one for a rule about not restarting silently: the caller is
    // asked to accept a restart it may not need, instead of one being performed it did not accept.
    const withMcp: BindingSpec = { ...sdk, mcp: ["a"] };
    expect(rebindTier(withMcp, { mcpServers: { a: { command: "a" } } }, true)).toBe("T1");
    // An empty target against an empty binding really is unchanged.
    expect(rebindTier(sdk, { mcpServers: {} }, true)).toBeNull();
  });

  it("charges T2 for a vendor change", () => {
    expect(rebindTier(sdk, { vendor: "codex" }, true)).toBe("T2");
  });

  it("takes the most expensive tier when several fields change at once", () => {
    expect(rebindTier(sdk, { model: "opus", mode: "pty" }, true)).toBe("T1");
    expect(rebindTier(sdk, { model: "opus", vendor: "codex" }, true)).toBe("T2");
  });
});

describe("tier ordering", () => {
  it("orders the tiers by cost", () => {
    expect(tierExceeds("T1", "T0")).toBe(true);
    expect(tierExceeds("T0", "T1")).toBe(false);
    expect(tierExceeds("T0", "T0")).toBe(false);
    expect(tierExceeds("T3", "T2")).toBe(true);
    expect(maxTier("T0", "T2")).toBe("T2");
    expect(maxTier("T3", "T1")).toBe("T3");
  });
});

describe("mcpNames", () => {
  it("sorts names so a binding's MCP identity is order-independent", () => {
    expect(mcpNames({ z: { command: "z" }, a: { command: "a" } })).toEqual(["a", "z"]);
    expect(mcpNames(undefined)).toBeUndefined();
  });
});

describe("endpointEnv", () => {
  it("names the variable each vendor actually reads", () => {
    expect(endpointEnv("claude", "https://p.test")).toEqual({ ANTHROPIC_BASE_URL: "https://p.test" });
    expect(endpointEnv("codex", "https://p.test")).toEqual({ OPENAI_BASE_URL: "https://p.test" });
  });
});

describe("redactEndpoint", () => {
  it("strips userinfo and query, which is where a URL keeps its secrets", () => {
    expect(redactEndpoint("https://key:s3cret@proxy.test/v1?token=abc#frag")).toBe("https://proxy.test/v1");
    expect(redactEndpoint("https://user@proxy.test/v1")).toBe("https://proxy.test/v1");
    expect(redactEndpoint("https://proxy.test:8443/v1")).toBe("https://proxy.test:8443/v1");
  });

  it("takes userinfo to the last @, since a password may contain one", () => {
    expect(redactEndpoint("https://user:p@ss@proxy.test/v1")).toBe("https://proxy.test/v1");
  });

  it("leaves a value it cannot parse alone rather than describing something else", () => {
    expect(redactEndpoint("not-a-url")).toBe("not-a-url");
  });
});

describe("SpawnArgs", () => {
  it("types the binding keys and passes everything else through", () => {
    const parsed = SpawnArgs.parse({
      adapterId: "claude",
      model: "opus",
      env: { ANTHROPIC_BASE_URL: "https://p.test" },
      mcpServers: { fs: { command: "mcp-fs", args: ["--root", "/x"] } },
      endpoint: "https://p.test",
      resume: "abc",
      forkSession: true,
    });
    expect(parsed.model).toBe("opus");
    expect(parsed.env).toEqual({ ANTHROPIC_BASE_URL: "https://p.test" });
    expect(parsed.resume).toBe("abc");
    expect(parsed.forkSession).toBe(true);
  });

  it("rejects an env whose values are not strings", () => {
    expect(SpawnArgs.safeParse({ env: { PORT: 8080 } }).success).toBe(false);
  });

  it("accepts the stdio and network MCP shapes and rejects a nonsense one", () => {
    expect(McpServerConfig.safeParse({ command: "mcp-fs" }).success).toBe(true);
    expect(McpServerConfig.safeParse({ type: "http", url: "https://m.test" }).success).toBe(true);
    expect(McpServerConfig.safeParse({ type: "http" }).success).toBe(false);
  });
});

describe("session.rebind", () => {
  it("defaults to the cheapest tier and to not interrupting", () => {
    const parsed = ClientCommand.parse({ type: "session.rebind", sessionId: "s", to: { mode: "pty" } });
    expect(parsed).toMatchObject({ acceptTier: "T0", interrupt: false });
  });

  it("carries an explicit tier acceptance", () => {
    const parsed = ClientCommand.parse({
      type: "session.rebind", sessionId: "s", to: { mode: "pty" }, acceptTier: "T1", interrupt: true,
    });
    expect(parsed).toMatchObject({ acceptTier: "T1", interrupt: true });
  });

  it("parses session.setModel", () => {
    expect(ClientCommand.parse({ type: "session.setModel", sessionId: "s", model: "opus" })).toEqual({
      type: "session.setModel", sessionId: "s", model: "opus",
    });
  });
});

describe("binding_changed", () => {
  it("is a normalized event kind, so a rebind survives archival and replay", () => {
    expect(EventKind.safeParse("binding_changed").success).toBe(true);
  });

  it("records the tier, both bindings and whether the process restarted", () => {
    const data = BindingChangedData.parse({
      conversationId: "c-1",
      tier: "T1",
      from: { vendor: "claude", mode: "sdk" },
      to: { vendor: "claude", mode: "pty" },
      restarted: true,
    });
    expect(data.restarted).toBe(true);
    expect(data.lost).toEqual([]);
  });
});

describe("SessionSummary", () => {
  it("carries the conversation and its live binding, and tolerates a daemon that omits them", () => {
    const base = {
      sessionId: "s", machineId: "m", vendor: "claude", cwd: "/x",
      status: "running", startedAt: "2026-01-01T00:00:00.000Z", lastSeq: -1,
    };
    expect(SessionSummary.parse(base).conversationId).toBeUndefined();
    expect(SessionSummary.parse(base).mode).toBeUndefined();
    const full = SessionSummary.parse({ ...base, conversationId: "c-1", mode: "pty", model: "opus", endpoint: "https://p.test" });
    expect(full).toMatchObject({ conversationId: "c-1", mode: "pty", model: "opus", endpoint: "https://p.test" });
  });
});

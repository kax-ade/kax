import { describe, expect, it } from "vitest";
import type { ConfigEditMsg, EnvironmentIssueMsg, MachineProvider, NodeRuntimeResolutionMsg } from "@cadre/protocol";
import {
  ENVIRONMENT_CHECKS,
  hasProblems,
  isBatchShim,
  runEnvironmentChecks,
  stillSettling,
  type EnvironmentCheck,
  type EnvironmentCheckInput,
} from "./environmentChecks.js";

const located = { path: "/usr/bin/node", version: "22.12.0", source: "system" as const };
const node = (over: Partial<NodeRuntimeResolutionMsg> = {}): NodeRuntimeResolutionMsg => ({
  node: located, configured: null, system: located, systemError: null, managed: null,
  managedVersion: "22.12.0", minimumMajor: 22, ...over,
});

function provider(vendor: "claude" | "codex" | "gemini", over: Partial<MachineProvider> = {}): MachineProvider {
  return {
    vendor,
    mode: "cli",
    profiles: [],
    executable: { path: `/usr/local/bin/${vendor}`, version: "9.9.9", state: "ok", method: "auto" },
    reference: { entries: [{ key: "account.email", value: "dev@test" }] },
    ...over,
  } as MachineProvider;
}

/** A machine with Claude installed, signed in and current — nothing to say. */
function healthy(over: Partial<EnvironmentCheckInput> = {}): EnvironmentCheckInput {
  return {
    machine: { capabilities: ["claude"] },
    providers: [provider("claude")],
    node: node(),
    ...over,
  };
}

const ids = (input: EnvironmentCheckInput) => runEnvironmentChecks(input).map((f) => f.id);

describe("environment checks", () => {
  it("say nothing about a healthy machine", () => {
    expect(runEnvironmentChecks(healthy())).toEqual([]);
  });

  it("say nothing while every read is still in flight", () => {
    expect(runEnvironmentChecks({ machine: undefined, providers: undefined, node: undefined })).toEqual([]);
  });

  it("report a failed read with a re-detect, not an all-clear", () => {
    const findings = runEnvironmentChecks(healthy({ providers: undefined, providersError: "timed out" }));
    expect(findings).toEqual([
      { id: "reads:providers", severity: "warning", message: "providersReadFailed", detail: "timed out", fix: { kind: "redetect" } },
    ]);
  });

  it("report a missing Node with the daemon's own sentence and the Node page", () => {
    const [finding] = runEnvironmentChecks(healthy({ node: node({ node: null, system: null, systemError: "node was not found on PATH" }) }));
    expect(finding).toMatchObject({ id: "node:missing", severity: "error", detail: "node was not found on PATH", fix: { kind: "openNode" } });
  });

  it("report a configured Node path that points at nothing, even when a fallback ran", () => {
    const configured = { path: "C:/gone/node.exe", version: null, error: "Node executable was not found at this path." };
    const withFallback = runEnvironmentChecks(healthy({ node: node({ configured }) }));
    expect(withFallback).toEqual([expect.objectContaining({ id: "node:configured", severity: "warning", params: { path: "C:/gone/node.exe" } })]);
    const without = runEnvironmentChecks(healthy({ node: node({ configured, node: null }) }));
    expect(without.map((f) => [f.id, f.severity])).toEqual([["node:configured", "error"]]);
  });

  it("say nothing about an agent that is not installed while another one runs", () => {
    expect(runEnvironmentChecks(healthy({
      machine: { capabilities: ["claude"], unavailable: [{ vendor: "codex", reason: "codex: not found on PATH" }, { vendor: "gemini", reason: "no gemini" }] },
    }))).toEqual([]);
  });

  it("call it an error when no agent at all can be launched, with install links for the alpha agents", () => {
    const findings = runEnvironmentChecks({
      machine: { capabilities: [], unavailable: [{ vendor: "claude", reason: "no claude" }, { vendor: "codex", reason: "no codex" }, { vendor: "gemini", reason: "no gemini" }] },
      providers: undefined,
      node: node(),
    });
    expect(findings.map((f) => [f.id, f.severity])).toEqual([
      ["executable:none", "error"], ["executable:claude", "info"], ["executable:codex", "info"],
    ]);
    expect(findings[2]).toMatchObject({ detail: "no codex", fix: { kind: "openInstall", vendor: "codex", url: "https://github.com/openai/codex" } });
    expect(hasProblems(findings)).toBe(true);
  });

  it("call a chosen path that resolves to nothing an error, naming the path", () => {
    const findings = runEnvironmentChecks(healthy({
      providers: [provider("claude", { executable: { state: "missing", method: "path", configuredPath: "D:/tools/claude.exe", detail: "no such file" } } as never)],
    }));
    expect(findings[0]).toMatchObject({
      id: "executable:claude", severity: "error", message: "executableNotFound",
      params: { vendor: "Claude", path: "D:/tools/claude.exe" }, detail: "no such file",
      fix: { kind: "openProviders", vendor: "claude" },
    });
  });

  it("flag npm's .cmd shim and the daemon's identity doubt as warnings", () => {
    const findings = runEnvironmentChecks(healthy({
      providers: [provider("claude", { executable: { path: "C:\\npm\\claude.CMD", version: "9.9.9", state: "ok", method: "auto", warning: "the banner does not name Claude Code" } } as never)],
    }));
    expect(findings.map((f) => [f.id, f.severity])).toEqual([
      ["executable:claude:shim", "warning"], ["executable:claude:identity", "warning"],
    ]);
    expect(findings[1]!.detail).toBe("the banner does not name Claude Code");
  });

  it("report a program the OS refuses to run", () => {
    const findings = runEnvironmentChecks(healthy({
      providers: [provider("claude", { executable: { path: "/x/claude", state: "rejected", method: "auto", detail: "exec format error" } } as never)],
    }));
    expect(findings[0]).toMatchObject({ id: "executable:claude", severity: "error", message: "executableRejected", detail: "exec format error" });
  });

  it("note, without calling it a problem, an agent whose sign-in CADRE cannot see", () => {
    const findings = runEnvironmentChecks(healthy({ providers: [provider("claude", { reference: { entries: [] } })] }));
    expect(findings).toEqual([expect.objectContaining({
      id: "credential:claude", severity: "info", fix: { kind: "copyCommand", vendor: "claude", command: "claude auth login" },
    })]);
    expect(hasProblems(findings)).toBe(false);
  });

  it("say nothing about sign-in when a settings file or the active profile holds a token", () => {
    const viaFile = provider("claude", { reference: { entries: [] }, settingsFile: { paths: [], hasToken: true } });
    expect(runEnvironmentChecks(healthy({ providers: [viaFile] }))).toEqual([]);
    const viaProfile = provider("claude", {
      reference: { entries: [] }, mode: "profile", activeProfileId: "p1",
      profiles: [{ id: "p1", name: "Proxy", hasToken: true }],
    } as never);
    expect(runEnvironmentChecks(healthy({ providers: [viaProfile] }))).toEqual([]);
  });

  it("report a settings file that does not parse instead of calling it signed out", () => {
    const findings = runEnvironmentChecks(healthy({
      machine: { capabilities: ["claude", "codex"] },
      providers: [provider("claude"), provider("codex", { reference: { path: "/h/.codex/config.toml", entries: [], detail: "this file is not valid TOML" } })],
    }));
    expect(findings.map((f) => f.id)).toEqual(["credential:codex:file"]);
    expect(findings[0]).toMatchObject({ severity: "error", detail: "this file is not valid TOML", params: { vendor: "Codex", path: "/h/.codex/config.toml" } });
  });

  it("report a failed test turn with the vendor's words and a re-test", () => {
    const findings = runEnvironmentChecks(healthy({
      providers: [provider("claude", {
        probe: { state: "fail", route: "settings-file", error: "connect ECONNREFUSED 10.0.0.9:443" },
        settingsFile: { paths: [], baseUrl: "https://10.0.0.9", hasToken: true },
      })],
    }));
    expect(findings).toEqual([expect.objectContaining({
      id: "probe:claude", severity: "error", detail: "connect ECONNREFUSED 10.0.0.9:443",
      message: "probeFailedAt", params: { vendor: "Claude", endpoint: "https://10.0.0.9" }, fix: { kind: "retest", vendor: "claude" },
    })]);
  });

  it("name no endpoint for a failed turn on a route the settings file did not supply", () => {
    const [finding] = runEnvironmentChecks(healthy({
      providers: [provider("claude", {
        probe: { state: "fail", route: "cli", error: "401" },
        settingsFile: { paths: [], baseUrl: "https://10.0.0.9", hasToken: true },
      })],
    }));
    expect(finding).toMatchObject({ message: "probeFailed", params: { vendor: "Claude" } });
  });

  it("note an agent older than the tested build, as information", () => {
    const findings = runEnvironmentChecks(healthy({
      providers: [provider("claude", { executable: { path: "/c", version: "1.0.0", state: "ok", method: "auto" } } as never)],
    }));
    expect(findings).toEqual([expect.objectContaining({ id: "cli-version:claude", severity: "info" })]);
  });

  it("list errors first, then warnings, then information", () => {
    const order = runEnvironmentChecks({
      machine: { capabilities: ["claude"] },
      providers: [provider("claude", { executable: { path: "C:/npm/claude.cmd", version: "1.0.0", state: "ok", method: "auto" } } as never)],
      node: node({ node: null, system: null, systemError: "none" }),
    }).map((f) => f.severity);
    expect(order).toEqual(["error", "warning", "info"]);
  });

  it("run an appended check without any other change", () => {
    const extra: EnvironmentCheck = { id: "extra", run: () => [{ id: "extra:1", severity: "info", message: "cliOutdated" }] };
    expect(runEnvironmentChecks(healthy(), [...ENVIRONMENT_CHECKS, extra]).map((f) => f.id)).toEqual(["extra:1"]);
    expect(ids(healthy())).toEqual([]);
  });

  it("do not call a machine agent-less when an installed agent is merely refused", () => {
    const findings = runEnvironmentChecks({
      machine: { capabilities: [], unavailable: [{ vendor: "codex", reason: "no codex" }, { vendor: "gemini", reason: "no gemini" }] },
      providers: [provider("claude", { executable: { path: "/x/claude", state: "rejected", method: "auto", detail: "exec format error" } } as never)],
      node: node(),
    });
    expect(findings.map((f) => f.id)).toEqual(["executable:claude"]);
  });

  it("report the daemon still checking a program or running a test turn", () => {
    expect(stillSettling(undefined)).toBe(false);
    expect(stillSettling([provider("claude")])).toBe(false);
    expect(stillSettling([provider("claude", { executable: { path: "/c", state: "checking", method: "auto" } } as never)])).toBe(true);
    expect(stillSettling([provider("claude", { probe: { state: "probing", route: "cli" } })])).toBe(true);
  });

  it("recognise a batch shim by extension only", () => {
    expect(isBatchShim("C:/npm/codex.cmd")).toBe(true);
    expect(isBatchShim("C:/x/run.BAT")).toBe(true);
    expect(isBatchShim("C:/x/claude.exe")).toBe(false);
    expect(isBatchShim(undefined)).toBe(false);
  });
});

describe("idle worktrees (#1385)", () => {
  it("is silent with none or before the worktrees are known", () => {
    expect(ids(healthy())).not.toContain("idle-worktrees");
    expect(ids(healthy({ idleWorktrees: { count: 0 } }))).not.toContain("idle-worktrees");
  });

  it("reports the count and, when known, the size, as information that routes to the cleanup", () => {
    const [finding] = runEnvironmentChecks(healthy({ idleWorktrees: { count: 6, size: "5.1 GB" } }));
    expect(finding).toMatchObject({
      id: "idle-worktrees",
      severity: "info",
      message: "idleWorktreesSized",
      params: { count: "6", size: "5.1 GB" },
      fix: { kind: "reviewIdleWorktrees" },
    });
    expect(hasProblems([finding!])).toBe(false);
    expect(runEnvironmentChecks(healthy({ idleWorktrees: { count: 2 } }))[0]?.message).toBe("idleWorktrees");
  });
});

describe("the machine's own environment check (#1380)", () => {
  const edit: ConfigEditMsg = {
    action: "disable-mcp", target: "codex-config", path: ["mcp_servers", "unityMCP"],
    file: "/home/me/.codex/config.toml", key: "mcp_servers.unityMCP.enabled", after: "false",
  };
  const unity: EnvironmentIssueMsg = {
    id: "mcp-unreachable:codex:unityMCP", kind: "mcp-unreachable", vendor: "codex", subject: "unityMCP",
    target: "http://127.0.0.1:8080/mcp", file: "/home/me/.codex/config.toml",
    detail: "127.0.0.1:8080 refused the connection; nothing is listening there", edit,
  };

  it("reports a daemon issue with the daemon's sentence and its proposed edit as the fix", () => {
    const findings = runEnvironmentChecks(healthy({ environment: [unity] }));
    const finding = findings.find((f) => f.id === "environment:mcp-unreachable:codex:unityMCP")!;
    expect(finding.severity).toBe("warning");
    expect(finding.message).toBe("mcpUnreachable");
    expect(finding.params).toMatchObject({ vendor: "Codex", subject: "unityMCP", target: "http://127.0.0.1:8080/mcp" });
    expect(finding.detail).toContain("refused");
    expect(finding.fix).toEqual({ kind: "editConfig", edit });
  });

  it("calls a dead proxy an error, and routes a settings-file one to its settings", () => {
    const findings = runEnvironmentChecks(healthy({ environment: [
      { id: "endpoint-unreachable:machine:HTTPS_PROXY", kind: "endpoint-unreachable", subject: "HTTPS_PROXY", target: "http://127.0.0.1:7890" },
      { id: "endpoint-unreachable:claude:f:ANTHROPIC_BASE_URL", kind: "endpoint-unreachable", vendor: "claude", subject: "ANTHROPIC_BASE_URL", target: "http://10.0.0.9:8080", file: "/home/me/.claude/settings.json" },
    ] }));
    const proxy = findings.find((f) => f.params?.subject === "HTTPS_PROXY")!;
    expect(proxy.severity).toBe("error");
    expect(proxy.fix).toEqual({ kind: "redetect" });
    const base = findings.find((f) => f.params?.subject === "ANTHROPIC_BASE_URL")!;
    expect(base.message).toBe("endpointUnreachableIn");
    expect(base.fix).toEqual({ kind: "openProviders", vendor: "claude" });
  });

  it("offers to hide only the unserved models not already hidden, and is silent once all are", () => {
    const issue: EnvironmentIssueMsg = { id: "model-not-served:codex:http://p", kind: "model-not-served", vendor: "codex", subject: "http://p", models: ["o3", "gpt-5-codex"] };
    const some = runEnvironmentChecks(healthy({ environment: [issue], hiddenModels: { codex: ["o3"] } }));
    const finding = some.find((f) => f.message === "modelsNotServed")!;
    expect(finding.fix).toEqual({ kind: "hideModels", vendor: "codex", models: ["gpt-5-codex"] });
    expect(finding.params?.count).toBe("1");
    const none = runEnvironmentChecks(healthy({ environment: [issue], hiddenModels: { codex: ["o3", "gpt-5-codex"] } }));
    expect(none.some((f) => f.message === "modelsNotServed")).toBe(false);
  });

  it("says when the check failed, and reads an unknown kind as a problem", () => {
    expect(ids(healthy({ environmentError: "refused" }))).toContain("environment:read");
    const other = runEnvironmentChecks(healthy({ environment: [{ id: "x", kind: "future-kind", subject: "thing" }] }));
    expect(other.find((f) => f.id === "environment:x")?.message).toBe("environmentOther");
  });
});

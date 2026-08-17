import { describe, it, expect } from "vitest";
import { claudeAvailabilityProbe, codexAvailabilityProbe } from "./availability.js";
import type { ClaudeExecutableDeps } from "./claude/executable.js";
import type { CodexPathDeps } from "./codex-sdk/executable.js";

/** A machine with a known `PATH` and known files on it, for a platform this one may not be. */
function machine(files: string[], env: NodeJS.ProcessEnv = {}): {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  isExecutable: (path: string) => boolean;
  isDirectory: () => boolean;
} {
  return {
    platform: "linux",
    env: { PATH: "/usr/bin:/usr/local/bin", ...env },
    isExecutable: (path) => files.includes(path),
    isDirectory: () => false,
  };
}

const noSdk = { resolveSdkBinary: () => null };

describe("claudeAvailabilityProbe", () => {
  it("says available when the executable resolves", () => {
    const deps: ClaudeExecutableDeps = { ...machine(["/usr/bin/claude"]), ...noSdk };
    expect(claudeAvailabilityProbe(deps)()).toEqual({ available: true });
  });

  /** The case the daemon used to report as `vendors claude, codex`: nothing installed anywhere. */
  it("says unavailable with a reason naming the executable and the override", () => {
    const deps: ClaudeExecutableDeps = { ...machine([]), ...noSdk };
    const result = claudeAvailabilityProbe(deps)();
    expect(result.available).toBe(false);
    if (result.available) return;
    expect(result.reason).toContain("Claude Code was not found on PATH");
    expect(result.reason).toContain("claude");
    expect(result.reason).toContain("CADRE_CLAUDE_PATH");
  });

  it("counts the SDK's bundled binary, which is what a workspace install actually runs", () => {
    const deps: ClaudeExecutableDeps = {
      ...machine([]),
      resolveSdkBinary: () => "/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude",
    };
    expect(claudeAvailabilityProbe(deps)()).toEqual({ available: true });
  });

  it("reports a batch shim as unavailable, naming it rather than saying nothing is installed", () => {
    // Node cannot spawn a `.cmd` without a shell, so an npm global shim is a `claude` that is on
    // PATH and cannot be launched — "not found" would send someone to reinstall what they have.
    const deps: ClaudeExecutableDeps = {
      platform: "win32",
      env: { PATH: "C:\\shims", PATHEXT: ".EXE;.CMD" },
      isExecutable: (path) => path === "C:\\shims\\claude.cmd",
      resolveSdkBinary: () => null,
    };
    const result = claudeAvailabilityProbe(deps)();
    expect(result.available).toBe(false);
    if (result.available) return;
    expect(result.reason).toContain("C:\\shims\\claude.cmd");
    expect(result.reason).toContain("shim");
  });
});

describe("codexAvailabilityProbe", () => {
  it("says available when the executable resolves", () => {
    const deps: CodexPathDeps = machine(["/usr/local/bin/codex"]);
    expect(codexAvailabilityProbe(deps)()).toEqual({ available: true });
  });

  /**
   * `resolveCodexAppServerCommand` never throws — its last resort is a bare `codex` spawn with the
   * diagnosis prepared for later. The probe has to raise that prepared diagnosis, or a machine with
   * no Codex would advertise one on the strength of a command it has not run.
   */
  it("says unavailable with the reason the spawn would have failed with", () => {
    const result = codexAvailabilityProbe(machine([]))();
    expect(result.available).toBe(false);
    if (result.available) return;
    expect(result.reason).toContain("Codex CLI was not found on PATH");
    expect(result.reason).toContain("CADRE_CODEX_PATH");
  });

  it("honours the override, so a machine with Codex off PATH is not called empty-handed", () => {
    const deps: CodexPathDeps = machine(["/opt/codex/bin/codex"], { CADRE_CODEX_PATH: "/opt/codex/bin/codex" });
    expect(codexAvailabilityProbe(deps)()).toEqual({ available: true });
  });

  it("reports a bad override as such rather than falling through to a PATH answer", () => {
    const deps: CodexPathDeps = machine(["/usr/local/bin/codex"], { CADRE_CODEX_PATH: "codex" });
    const result = codexAvailabilityProbe(deps)();
    expect(result.available).toBe(false);
    if (result.available) return;
    expect(result.reason).toContain("absolute path");
  });
});

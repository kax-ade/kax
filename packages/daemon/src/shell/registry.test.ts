import { describe, expect, it } from "vitest";
import { ShellProcessRegistry, imageMatches } from "./registry.js";

function harness(options: {
  stored?: unknown;
  alive?: (pid: number) => boolean;
  matches?: (pid: number, image: string) => boolean;
  bootedAt?: number;
} = {}) {
  let file = options.stored === undefined ? undefined : JSON.stringify(options.stored);
  const killed: number[] = [];
  const registry = new ShellProcessRegistry("/state/shells.json", {
    readFile: () => {
      if (file === undefined) throw new Error("ENOENT");
      return file;
    },
    writeFile: (_path, contents) => { file = contents; },
    isAlive: options.alive ?? (() => true),
    matchesImage: options.matches ?? (() => true),
    kill: (pid) => killed.push(pid),
    bootedAt: () => options.bootedAt ?? 1_000_000,
  });
  return { registry, killed, read: () => (file === undefined ? undefined : JSON.parse(file) as unknown[]) };
}

const record = (over: Record<string, unknown> = {}) => ({
  terminalId: "t-1", pid: 4242, image: "/bin/bash", bootedAt: 1_000_000,
  startedAt: "2026-08-12T00:00:00.000Z", ...over,
});

describe("the crash case: shells whose daemon died without closing them (§5)", () => {
  it("kills what a previous daemon left running, and forgets it", () => {
    const { registry, killed, read } = harness({ stored: [record()] });
    expect(registry.reconcile()).toHaveLength(1);
    expect(killed).toEqual([4242]);
    expect(read()).toEqual([]);
  });

  it("does nothing when the machine has rebooted since the record was written", () => {
    // Nothing survives a reboot, so the pid is certainly somebody else's now.
    const { registry, killed } = harness({ stored: [record({ bootedAt: 500_000 })] });
    expect(registry.reconcile()).toEqual([]);
    expect(killed).toEqual([]);
  });

  it("tolerates the second of drift between two os.uptime() readings", () => {
    const { registry, killed } = harness({ stored: [record({ bootedAt: 1_000_000 - 900 })] });
    expect(killed).toEqual([]);
    expect(registry.reconcile()).toHaveLength(1);
    expect(killed).toEqual([4242]);
  });

  it("does not kill a pid that has been reused by something else", () => {
    // The guard that makes this safe to *perform* rather than merely to log: `live_session` accepts
    // the pid-reuse hazard because it drives a refusal; this drives a kill.
    const { registry, killed } = harness({ stored: [record()], matches: () => false });
    expect(registry.reconcile()).toEqual([]);
    expect(killed).toEqual([]);
  });

  it("skips a pid that is already gone", () => {
    const { registry, killed } = harness({ stored: [record()], alive: () => false });
    expect(registry.reconcile()).toEqual([]);
    expect(killed).toEqual([]);
  });

  it("survives a missing, unreadable or nonsense file", () => {
    for (const stored of [undefined, "not json", { not: "an array" }, [null, 7, { pid: "nope" }]]) {
      const { registry, killed } = harness(stored === "not json" ? {} : { stored });
      expect(() => registry.reconcile()).not.toThrow();
      expect(killed).toEqual([]);
    }
  });

  it("records and forgets live shells", () => {
    const { registry, read } = harness({ stored: [] });
    registry.add({ terminalId: "t-9", pid: 77, image: "cmd.exe", startedAt: "2026-08-12T00:00:00.000Z" });
    expect(read()).toEqual([{ terminalId: "t-9", pid: 77, image: "cmd.exe", startedAt: "2026-08-12T00:00:00.000Z", bootedAt: 1_000_000 }]);
    registry.remove("t-9");
    expect(read()).toEqual([]);
    // Removing something it never had must not rewrite the file for nothing.
    registry.remove("t-9");
    expect(read()).toEqual([]);
  });
});

describe("imageMatches", () => {
  it("compares basenames, case-insensitively", () => {
    const run = (() => ({ stdout: '"cmd.exe","4242","Console","1","5,000 K"' })) as never;
    expect(imageMatches(4242, "C:\\Windows\\System32\\cmd.exe", run)).toBe(true);
    expect(imageMatches(4242, "C:\\Windows\\System32\\powershell.exe", run)).toBe(false);
  });

  it("compares exactly, so a recorded shell does not match a process it is a substring of", () => {
    // The reason this is not a substring test: `/bin/sh` is inside `ssh`, `zsh` and `bash`, so a
    // reused pid now held by an SSH session would be killed by a daemon cleaning up after a crash.
    for (const impostor of ["ssh", "zsh", "bash", "dash"]) {
      const run = (() => ({ stdout: `${impostor}\n` })) as never;
      expect(imageMatches(4242, "/bin/sh", run), impostor).toBe(false);
    }
    expect(imageMatches(4242, "/bin/sh", (() => ({ stdout: "sh\n" })) as never)).toBe(true);
    // A path in the probe's own output is reduced to its basename, as the recorded value is.
    expect(imageMatches(4242, "/bin/sh", (() => ({ stdout: "/usr/bin/sh\n" })) as never)).toBe(true);
  });

  it("answers 'no' when the probe produced nothing or threw", () => {
    // A probe that could not run must not authorize a kill.
    expect(imageMatches(4242, "cmd.exe", (() => ({ stdout: "" })) as never)).toBe(false);
    expect(imageMatches(4242, "cmd.exe", (() => { throw new Error("no tasklist"); }) as never)).toBe(false);
    expect(imageMatches(4242, "", (() => ({ stdout: "anything" })) as never)).toBe(false);
  });
});

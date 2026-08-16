import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeLiveness, type ProcessProbe } from "./liveness.js";
import { CodexLiveness, VendorLiveness } from "./liveness-codex.js";

function probe(over: Partial<ProcessProbe> = {}): ProcessProbe {
  return {
    isAlive: () => true,
    bootedAtMs: () => 0,
    startTokenOf: async () => "tok",
    requestStop: () => true,
    ...over,
  };
}

async function claudeDir(entries: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cadre-liveness-"));
  for (const [name, body] of Object.entries(entries)) {
    await writeFile(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
  }
  return dir;
}

describe("ClaudeLiveness", () => {
  it("names the process running a session, with its pid and cwd", async () => {
    const dir = await claudeDir({
      "1234.json": { pid: 1234, sessionId: "sess-a", cwd: "/work", startedAt: 10, procStart: "639218045301252010" },
    });
    const probes = new ClaudeLiveness({ dir, processes: probe() });
    await probes.refresh();
    expect(probes.occupantOf("claude", "sess-a")).toEqual({
      kind: "process", pid: 1234, cwd: "/work", procStart: "639218045301252010",
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("reports nothing for a session with no entry", async () => {
    const dir = await claudeDir({ "1234.json": { pid: 1234, sessionId: "other" } });
    const probes = new ClaudeLiveness({ dir, processes: probe() });
    await probes.refresh();
    expect(probes.occupantOf("claude", "sess-a")).toBeNull();
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * The rule that reversed late in the design, and the one most likely to be "corrected" back.
   *
   * No signal is **`dead`**, not a cautious `occupied`. Being wrong toward occupied blocks a
   * legitimate user with no recourse; being wrong toward dead risks a second writer, which
   * divergence detection (§6) already watches for and which the user can cause anyway by opening a
   * terminal. `null` here is "nothing seen", never "nothing running".
   */
  it("reports nothing when the registry cannot be read at all", async () => {
    const probes = new ClaudeLiveness({ dir: join(tmpdir(), "cadre-no-such-dir-9f2a"), processes: probe() });
    await probes.refresh();
    expect(probes.occupantOf("claude", "sess-a")).toBeNull();
  });

  /**
   * One corrupt file must not blind the probe to every *other* session.
   *
   * This assertion was inverted, and the inversion is instructive: failing the whole read used to be
   * the **cautious** move, because no-signal read `occupied`. Once no-signal became `dead`, the same
   * line became the most permissive outcome available — a single unparseable file would report every
   * live Claude session as `dead`, offering to awaken conversations that are being actively written.
   * The behaviour never changed; its justification silently reversed underneath it.
   *
   * The session the bad entry named still reads `dead` — there is genuinely no signal for it, which
   * is exactly the case the rule covers. The ones that *do* have signal keep it.
   */
  it("skips an entry that will not parse without discarding the rest of the registry", async () => {
    const dir = await claudeDir({ "1234.json": { pid: 1234, sessionId: "sess-a" }, "9.json": "{ not json" });
    const probes = new ClaudeLiveness({ dir, processes: probe() });
    await probes.refresh();
    expect(probes.occupantOf("claude", "sess-a")).toMatchObject({ kind: "process", pid: 1234 });
    await rm(dir, { recursive: true, force: true });
  });

  it("treats a dead pid as no occupant", async () => {
    const dir = await claudeDir({ "1234.json": { pid: 1234, sessionId: "sess-a" } });
    const probes = new ClaudeLiveness({ dir, processes: probe({ isAlive: () => false }) });
    await probes.refresh();
    expect(probes.occupantOf("claude", "sess-a")).toBeNull();
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * Pid reuse, bounded to one uptime. An entry claiming to have started before the machine booted
   * describes a process that no longer exists, whatever now holds the number.
   */
  it("treats an entry that predates this boot as stale, however alive its pid looks", async () => {
    const dir = await claudeDir({ "1234.json": { pid: 1234, sessionId: "sess-a", startedAt: 500 } });
    const probes = new ClaudeLiveness({ dir, processes: probe({ bootedAtMs: () => 1000 }) });
    await probes.refresh();
    expect(probes.occupantOf("claude", "sess-a")).toBeNull();
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * Regression, issue #148 S3: the registry is a directory any program running as this user can
   * write, and its `pid` went from `JSON.parse` to `process.kill` with only `typeof === "number"`
   * in between. On POSIX `kill(0, SIGTERM)` signals **every process in cadred's own process
   * group** and `kill(-1, ...)` signals every process this user can signal — so one hostile or
   * corrupt `~/.claude/sessions/*.json` turned "stop this session" into a self-inflicted logout.
   *
   * A pid is a positive integer. Anything else names no process and is dropped at the parse, which
   * is the only place that sees the untrusted bytes.
   */
  it("drops a registry entry whose pid is not a process id", async () => {
    const dir = await claudeDir({
      "a.json": { pid: 0, sessionId: "sess-group" },
      "b.json": { pid: -1, sessionId: "sess-everything" },
      "c.json": { pid: 1.5, sessionId: "sess-fractional" },
      "d.json": { pid: 1234, sessionId: "sess-ok" },
    });
    const probes = new ClaudeLiveness({ dir, processes: probe() });
    await probes.refresh();
    expect(probes.occupantOf("claude", "sess-group")).toBeNull();
    expect(probes.occupantOf("claude", "sess-everything")).toBeNull();
    expect(probes.occupantOf("claude", "sess-fractional")).toBeNull();
    // And the rest of the registry is untouched — a bad entry is skipped, not fatal.
    expect(probes.occupantOf("claude", "sess-ok")).toMatchObject({ kind: "process", pid: 1234 });
    await rm(dir, { recursive: true, force: true });
  });

  describe("stop", () => {
    /**
     * Every case needs a registry the stop can **re-read**: the occupant it was handed came from a
     * snapshot that may be seconds old, and signalling a pid without re-checking is how a reused
     * number gets an unrelated program killed.
     */
    async function withEntry(over: Partial<{ procStart: string }> = {}) {
      return await claudeDir({ "1234.json": { pid: 1234, sessionId: "sess-a", ...over } });
    }

    it("asks, waits, and reports success once the process is gone", async () => {
      const dir = await withEntry();
      let alive = true;
      const asked: number[] = [];
      const probes = new ClaudeLiveness({
        dir, stopTimeoutMs: 500, stopPollMs: 5,
        processes: probe({
          isAlive: () => alive,
          requestStop: (pid) => { asked.push(pid); setTimeout(() => { alive = false; }, 10); return true; },
        }),
      });
      expect(await probes.stop("claude", { kind: "process", pid: 1234 })).toBeNull();
      expect(asked).toEqual([1234]);
      await rm(dir, { recursive: true, force: true });
    });

    /**
     * **Refuses rather than escalating.** An unkillable process is a reason to stop, not an obstacle
     * to route around — force-killing it is how a CLI mid-write leaves a truncated JSONL record,
     * which is the corruption this whole design exists to avoid.
     */
    it("refuses when the process will not stop, and never force-kills", async () => {
      const dir = await withEntry();
      const probes = new ClaudeLiveness({
        dir, stopTimeoutMs: 40, stopPollMs: 5,
        processes: probe({ isAlive: () => true }),
      });
      const refusal = await probes.stop("claude", { kind: "process", pid: 1234 });
      expect(refusal).toMatch(/did not stop/);
      expect(refusal).toMatch(/refusing to force-kill/);
      await rm(dir, { recursive: true, force: true });
    });

    /**
     * The pid is alive but is a *different* process: the original exited and the number was reused.
     * Without comparing start tokens either side, that reads as "unstoppable" and refuses forever.
     */
    it("counts a reused pid as stopped, by comparing start tokens either side", async () => {
      const dir = await withEntry();
      let token = "before";
      const probes = new ClaudeLiveness({
        dir, stopTimeoutMs: 200, stopPollMs: 5,
        processes: probe({
          isAlive: () => true,
          startTokenOf: async () => token,
          requestStop: () => { setTimeout(() => { token = "after"; }, 10); return true; },
        }),
      });
      expect(await probes.stop("claude", { kind: "process", pid: 1234 })).toBeNull();
      await rm(dir, { recursive: true, force: true });
    });

    it("refuses when the signal cannot be delivered at all", async () => {
      const dir = await withEntry();
      const probes = new ClaudeLiveness({ dir, processes: probe({ requestStop: () => false }) });
      expect(await probes.stop("claude", { kind: "process", pid: 1234 })).toMatch(/could not signal|cannot ask/);
      await rm(dir, { recursive: true, force: true });
    });

    /**
     * The occupant came from a snapshot; between then and now the process may have exited and its
     * pid been reused. Signalling on the strength of the stale row is how an unrelated program gets
     * killed, so the registry is re-read and its own token compared against the one captured.
     */
    it("refuses to signal a pid the registry no longer describes the same way", async () => {
      const dir = await withEntry({ procStart: "NOW" });
      const stopped: number[] = [];
      const probes = new ClaudeLiveness({
        dir, processes: probe({ requestStop: (pid) => { stopped.push(pid); return true; } }),
      });
      const refusal = await probes.stop("claude", { kind: "process", pid: 1234, procStart: "THEN" });
      expect(refusal).toMatch(/no longer the process CADRE saw/);
      expect(stopped, "it signalled a process it had just decided was the wrong one").toEqual([]);
      await rm(dir, { recursive: true, force: true });
    });

    it("reports success without signalling anything when the process is already gone", async () => {
      const dir = await claudeDir({});
      const stopped: number[] = [];
      const probes = new ClaudeLiveness({
        dir, processes: probe({ requestStop: (pid) => { stopped.push(pid); return true; } }),
      });
      expect(await probes.stop("claude", { kind: "process", pid: 1234 })).toBeNull();
      expect(stopped).toEqual([]);
      await rm(dir, { recursive: true, force: true });
    });

    /**
     * Regression, issue #148 S3, the second half. The parse is where the untrusted bytes are
     * caught, but `stop` takes an occupant from its *caller* and is the function holding the
     * signal — so it re-checks rather than trusting that every future path into it has been
     * through `parseEntry`. A broadcast signal is not a failure mode worth one layer of defence.
     */
    it("refuses to signal a pid that names no process", async () => {
      const dir = await claudeDir({ "0.json": { pid: 0, sessionId: "sess-a" } });
      const stopped: number[] = [];
      const probes = new ClaudeLiveness({
        dir, processes: probe({ requestStop: (pid) => { stopped.push(pid); return true; } }),
      });
      expect(await probes.stop("claude", { kind: "process", pid: 0 })).toMatch(/nothing nameable/);
      expect(await probes.stop("claude", { kind: "process", pid: -1 })).toMatch(/nothing nameable/);
      expect(stopped, "it signalled a pid that is not a process id").toEqual([]);
      await rm(dir, { recursive: true, force: true });
    });
  });
});

describe("CodexLiveness", () => {
  async function locks(names: string[]): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "cadre-codexlocks-"));
    for (const n of names) await writeFile(join(dir, n), "");
    return dir;
  }

  /**
   * Measured on codex-cli 0.147.0: the lock appears when a thread starts being written and is
   * removed when it stops (2 files at rest against 730 rollouts; a third appeared within 3s of a
   * run and was gone by 9s). It names a thread and carries no pid, so the occupant is `unnamed`.
   */
  it("reports an unnamed occupant for a thread whose writer lock is held", async () => {
    const dir = await locks(["019ff51e-d88c-7361-8f10-fcee7db6e98c.lock"]);
    const probes = new CodexLiveness({ dir });
    await probes.refresh();
    const occupant = probes.occupantOf("codex", "019ff51e-d88c-7361-8f10-fcee7db6e98c");
    expect(occupant?.kind).toBe("unnamed");
    expect(occupant?.pid).toBeUndefined();
    await rm(dir, { recursive: true, force: true });
  });

  it("ignores the directory's own coordination lock", async () => {
    const dir = await locks([".coordination.lock"]);
    const probes = new CodexLiveness({ dir });
    await probes.refresh();
    expect(probes.occupantOf("codex", ".coordination")).toBeNull();
    await rm(dir, { recursive: true, force: true });
  });

  it("reports nothing for a thread with no lock, so it is awakenable", async () => {
    const dir = await locks(["someone-else.lock"]);
    const probes = new CodexLiveness({ dir });
    await probes.refresh();
    expect(probes.occupantOf("codex", "mine")).toBeNull();
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * Stopping requires naming, and every measured `codex.exe` command line carries no thread id
   * (`codex mcp-server -c …`). Killing a process picked by vendor name could end any of the user's
   * other sessions, so this refuses and says what to do instead.
   */
  it("refuses to stop what it cannot identify", async () => {
    const probes = new CodexLiveness({ dir: "/nope" });
    expect(await probes.stop("codex", { kind: "unnamed" })).toMatch(/cannot tell which one/);
  });
});

describe("VendorLiveness", () => {
  it("routes each vendor to its own probe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cadre-vendorlive-"));
    await writeFile(join(dir, "1234.json"), JSON.stringify({ pid: 1234, sessionId: "sess-a" }));
    const dispatch = new VendorLiveness({
      claude: new ClaudeLiveness({ dir, processes: probe() }),
      codex: new CodexLiveness({ dir: join(tmpdir(), "cadre-no-locks-1a2b") }),
    });
    await dispatch.refresh();
    expect(dispatch.occupantOf("claude", "sess-a")?.kind).toBe("process");
    expect(dispatch.occupantOf("codex", "sess-a")).toBeNull();
    await rm(dir, { recursive: true, force: true });
  });

  it("reports nothing for a vendor it has no probe for, rather than blocking it forever", async () => {
    const dispatch = new VendorLiveness({});
    expect(dispatch.occupantOf("claude", "anything")).toBeNull();
  });
});

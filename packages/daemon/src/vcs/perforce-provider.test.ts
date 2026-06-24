import { describe, it, expect } from "vitest";
import { PerforceProvider } from "./perforce-provider.js";
import type { P4Runner, P4RunOptions, P4RunResult } from "./p4-run.js";

function fakeRunner(handler: (args: string[], opts?: P4RunOptions) => P4RunResult): P4Runner {
  return { run: async (args, opts) => handler(args, opts) };
}
const ok = (stdout = ""): P4RunResult => ({ stdout, stderr: "", code: 0 });
const fail = (stderr = "err", code = 1): P4RunResult => ({ stdout: "", stderr, code });

describe("PerforceProvider basics", () => {
  it("advertises perforce capabilities (workspace isolation, needsConnection)", () => {
    const p = new PerforceProvider({ runner: fakeRunner(() => ok()) });
    expect(p.kind).toBe("perforce");
    expect(p.refKind).toBe("stream");
    expect(p.capabilities.isolation).toBe("workspace");
    expect(p.capabilities.needsConnection).toBe(true);
    expect(p.capabilities.branches).toBe(true);
  });

  it("health: ok when logged in, unauthenticated when login expired, unreachable when info fails", async () => {
    const okP = new PerforceProvider({ runner: fakeRunner((a) => (a[0] === "login" ? ok("User x ticket expires...") : ok())) });
    expect(await okP.health("/ws")).toBe("ok");
    const expired = new PerforceProvider({ runner: fakeRunner((a) => (a[0] === "login" ? fail("Your session has expired", 1) : ok())) });
    expect(await expired.health("/ws")).toBe("unauthenticated");
    const down = new PerforceProvider({ runner: fakeRunner(() => fail("Connect to server failed", 1)) });
    expect(await down.health("/ws")).toBe("unreachable");
  });
});

describe("PerforceProvider parsing", () => {
  it("detectRoot reads clientRoot + config from p4 info", async () => {
    const info = "... clientRoot /ws\n... serverAddress ssl:host:1666\n... userName alice\n... clientName ws1\n... clientStream //depot/dev\n";
    const calls: string[][] = [];
    const p = new PerforceProvider({ runner: fakeRunner((a) => {
      calls.push(a);
      return a[0] === "-ztag" && a[1] === "info" ? ok(info) : ok();
    }) });
    const d = await p.detectRoot("/ws/sub/dir");
    expect(calls[0]).toEqual(["-ztag", "info"]);
    expect(d?.root).toBe("/ws");
    expect((d?.config as any).stream).toBe("//depot/dev");
  });

  it("listWorktrees returns the current client stream as the primary worktree", async () => {
    const info = "... clientRoot /ws\n... clientStream //depot/dev\n";
    const p = new PerforceProvider({ runner: fakeRunner((a) => (a[0] === "-ztag" && a[1] === "info" ? ok(info) : ok(""))) });
    expect(await p.listWorktrees("/ws")).toEqual([{ ref: "//depot/dev", path: "/ws", isPrimary: true }]);
  });

  it("status reports dirty with an open-file count", async () => {
    const opened = "... depotFile //depot/dev/a.txt\n... action edit\n... clientFile /ws/a.txt\n";
    const p = new PerforceProvider({ runner: fakeRunner((a) => {
      if (a[0] === "-ztag" && a[1] === "opened") return ok(opened);
      return ok("");
    }) });
    const s = await p.status("/ws");
    expect(s.state).toBe("dirty");
    expect(s.changedFiles).toBe(1);
  });

  it("fileStatuses maps p4 actions to normalized statuses", async () => {
    const opened = "... clientFile /ws/a.txt\n... action edit\n\n... clientFile /ws/b.txt\n... action add\n";
    const p = new PerforceProvider({ runner: fakeRunner((a) => (a[0] === "-ztag" && a[1] === "opened" ? ok(opened) : ok(""))), clientRoot: "/ws" });
    const files = await p.fileStatuses("/ws");
    expect(files.find(f => f.path.endsWith("a.txt"))?.status).toBe("modified");
    expect(files.find(f => f.path.endsWith("b.txt"))?.status).toBe("added");
  });
});

describe("PerforceProvider worktree operations", () => {
  it("addWorktree creates a task stream, creates a stream client, then syncs", async () => {
    const calls: Array<{ args: string[]; opts?: P4RunOptions }> = [];
    const p = new PerforceProvider({ runner: fakeRunner((args, opts) => {
      calls.push({ args, opts });
      if (args[0] === "client" && args.includes("-o")) return ok("Client: old\nRoot: /old\nStream: //old\n");
      return ok("");
    }) });
    const wt = await p.addWorktree({ projectPath: "/ws", ref: "//depot/task/foo", base: "//depot/dev", dest: "/tmp/wt" });
    expect(wt).toEqual({ ref: "//depot/task/foo", path: "/tmp/wt", isPrimary: false });
    expect(calls.map((call) => call.args)).toEqual([
      ["stream", "-t", "task", "-P", "//depot/dev", "//depot/task/foo"],
      ["client", "-S", "//depot/task/foo", "-o"],
      ["client", "-i"],
      ["-c", "cadre-depot-task-foo", "sync"],
    ]);
    expect(calls[2].opts?.input).toContain("Root: /tmp/wt");
    expect(calls[2].opts?.input).toContain("Client: cadre-depot-task-foo");
  });

  it("merge returns conflict and reverts when unresolved files remain", async () => {
    const calls: string[][] = [];
    const unresolved = "... depotFile //depot/dev/a.txt\n";
    const p = new PerforceProvider({ runner: fakeRunner((args) => {
      calls.push(args);
      if (args.includes("resolve") && args.includes("-n")) return ok(unresolved);
      return ok("");
    }) });
    const result = await p.merge({ projectPath: "/ws", worktreePath: "/wt", ref: "//depot/task/foo", into: "//depot/dev" });
    expect(result).toEqual({ ok: false, conflict: true });
    expect(calls).toContainEqual(["-c", "cadre-depot-dev", "revert", "//..."]);
  });

  it("merge submits when resolve leaves no conflicts", async () => {
    const calls: string[][] = [];
    const p = new PerforceProvider({ runner: fakeRunner((args) => {
      calls.push(args);
      return ok("");
    }) });
    const result = await p.merge({ projectPath: "/ws", worktreePath: "/wt", ref: "//depot/task/foo", into: "//depot/dev" });
    expect(result).toEqual({ ok: true });
    expect(calls).toContainEqual(["-c", "cadre-depot-dev", "submit", "-d", "merge //depot/task/foo"]);
  });

  it("defaultRef and currentRef read the stream from config or p4 info", async () => {
    const info = "... clientStream //depot/main\n";
    const p = new PerforceProvider({ runner: fakeRunner((args) => (args[0] === "-ztag" && args[1] === "info" ? ok(info) : ok(""))) });
    expect(await p.defaultRef("/ws", { stream: "//depot/dev" })).toBe("//depot/dev");
    expect(await p.defaultRef("/ws")).toBe("//depot/main");
    expect(await p.currentRef("/ws", { stream: "//depot/dev" })).toBe("//depot/dev");
  });
});

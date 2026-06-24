import { describe, it, expect } from "vitest";
import { PerforceProvider } from "./perforce-provider.js";
import type { P4Runner, P4RunResult } from "./p4-run.js";

function fakeRunner(handler: (args: string[]) => P4RunResult): P4Runner {
  return { run: async (args) => handler(args) };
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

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

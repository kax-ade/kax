import { describe, it, expect, afterEach } from "vitest";
import { AdapterRegistry, SessionManager } from "cadred";
import { FakeAdapter, AsyncEventQueue } from "@cadre/adapter";
import { TransportClient } from "@cadre/transport";
import { startDaemon, type DaemonHandle } from "./index.js";
import { runSession } from "./index.js";

async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

let daemon: DaemonHandle | undefined;
afterEach(async () => { await daemon?.stop(); daemon = undefined; });

describe("cadre end-to-end", () => {
  it("spawns through the daemon, renders output, routes input and approvals", async () => {
    const fake = new FakeAdapter({
      scripted: [
        { kind: "assistant_text", data: { text: "pong" } },
        { kind: "permission_request", data: { requestId: "r-1", tool: "Bash", input: {} } },
      ],
      // The agent stays up while the approval round-trips. Without it the fake's stream closes in
      // the same tick it asks, which the daemon reads as "the CLI exited holding a question" and
      // withdraws — correctly, and fatally for a test whose point is the answer getting through.
      keepOpen: true,
    });
    const registry = new AdapterRegistry();
    registry.register(fake);
    const host = new SessionManager({ registry });
    daemon = await startDaemon({ port: 0, host });

    const client = new TransportClient(`ws://127.0.0.1:${daemon.port}`);
    const out: string[] = [];
    const input = new AsyncEventQueue<string>();
    const run = runSession({
      client,
      start: { mode: "spawn", vendor: "claude", cwd: ".", adapterId: "fake" },
      permissions: "allow",
      userId: "tester",
      name: "cli",
      lock: false,
      stdout: (l) => out.push(l),
      stderr: () => {},
      input,
    });

    await waitFor(() => out.includes("pong"));
    await waitFor(() => fake.decisions.length === 1);
    input.push("hello");
    await waitFor(() => fake.sent.includes("hello"));

    input.close();
    await run;

    expect(fake.decisions[0]).toEqual({ requestId: "r-1", decision: "allow", scope: "once" });
    expect(fake.sent).toContain("hello");
  });
});

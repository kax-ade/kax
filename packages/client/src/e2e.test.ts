import { describe, it, expect, afterEach } from "vitest";
import { AdapterRegistry, SessionManager } from "cadred";
import { FakeAdapter, type AgentAdapter } from "@cadre/adapter";
import { TransportServer } from "@cadre/transport";
import { createEngine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";

async function waitFor(cond: () => boolean, ms = 1500): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

let server: TransportServer | undefined;
let engine: ReturnType<typeof createEngine> | undefined;
afterEach(async () => {
  await engine?.disconnect();
  engine = undefined;
  await server?.stop();
  server = undefined;
});

describe("GUI end-to-end through a real daemon", () => {
  it("spawns, replays on attach, sends input, and approves", async () => {
    const fake = new FakeAdapter({
      scripted: [
        { kind: "assistant_text", data: { text: "pong" } },
        { kind: "permission_request", data: { requestId: "r-1", tool: "Bash", input: {} } },
      ],
      // Kept alive across the approval round-trip: a stream that closes in the same tick as the
      // request is a CLI that exited holding it, and the daemon withdraws a departed agent's
      // questions rather than letting a decision be recorded against nothing.
      keepOpen: true,
    });
    // FakeAdapter has id "fake"; wrap it so the registry resolves it via the
    // default "claude" vendor id used by controller.spawn("gui", "claude", ...).
    const asClaudeAdapter: AgentAdapter = {
      id: "claude",
      vendor: fake.vendor,
      capabilities: fake.capabilities,
      start: (opts) => fake.start(opts),
    };
    const registry = new AdapterRegistry();
    registry.register(asClaudeAdapter);
    const manager = new SessionManager({ registry });
    server = new TransportServer(manager);
    await server.start();

    const store = createSessionStore();
    store.getState().setDaemonUrl(`ws://127.0.0.1:${server.port}`);
    engine = createEngine();
    const controller = createController(store, engine);

    await controller.connect();
    controller.spawn("gui", "claude", ".");

    // lifecycle created -> exactly one session appears
    await waitFor(() => store.getState().sessions.size === 1);
    const sessionId = [...store.getState().sessions.keys()][0];

    // attach + replay populates the transcript with the scripted assistant text
    controller.openSession(sessionId);
    await waitFor(() =>
      (store.getState().transcripts.get(sessionId) ?? []).some(
        (e) => e.event.kind === "assistant_text",
      ),
    );

    // approve the pending permission request
    controller.decide(sessionId, "r-1", "allow");
    await waitFor(() => fake.decisions.length === 1);
    expect(fake.decisions[0]).toEqual({ requestId: "r-1", decision: "allow", scope: "once" });

    // send input reaches the adapter
    controller.sendInput(sessionId, "hello");
    await waitFor(() => fake.sent.includes("hello"));
    expect(fake.sent).toContain("hello");
  });
});

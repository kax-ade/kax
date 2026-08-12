import { describe, it, expect, afterEach } from "vitest";
import { AdapterRegistry, SessionManager } from "cadred";
import { FakeAdapter, type AgentAdapter } from "@cadre/adapter";
import { TransportServer } from "@cadre/transport";
import { createEngine, type Engine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController, type Controller } from "./store/controller.js";

async function waitFor(cond: () => boolean, ms = 1500): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

let server: TransportServer | undefined;
const engines: Engine[] = [];
afterEach(async () => {
  await Promise.all(engines.map((e) => e.disconnect()));
  engines.length = 0;
  await server?.stop();
  server = undefined;
});

function makeClient(url: string, userId: string, name: string): { store: ReturnType<typeof createSessionStore>; controller: Controller } {
  const store = createSessionStore();
  store.getState().setDaemonUrl(url);
  store.getState().setUserId(userId);
  store.getState().setName(name);
  const engine = createEngine();
  engines.push(engine);
  const controller = createController(store, engine);
  return { store, controller };
}

describe("multi-human end-to-end", () => {
  it("two clients see each other's presence (deduped) and attributed messages", async () => {
    // `keepOpen`: this test sends messages, and a conversation whose agent has exited is `dead` -
    // writing to a dead one awakens it rather than delivering. Keeping the agent alive is what
    // makes this a test about multi-human writing rather than about the awaken path.
    const fake = new FakeAdapter({ scripted: [], keepOpen: true });
    const asClaude: AgentAdapter = {
      id: "claude",
      vendor: fake.vendor,
      capabilities: fake.capabilities,
      start: (opts) => fake.start(opts),
    };
    const registry = new AdapterRegistry();
    registry.register(asClaude);
    const manager = new SessionManager({ registry });
    server = new TransportServer(manager);
    await server.start();
    const url = `ws://127.0.0.1:${server.port}`;

    const alice = makeClient(url, "u-a", "Alice");
    const bob = makeClient(url, "u-b", "Bob");
    await alice.controller.connect();
    await bob.controller.connect();

    alice.controller.spawn("gui", "claude", ".");
    await waitFor(() => alice.store.getState().sessions.size === 1);
    const sessionId = [...alice.store.getState().sessions.keys()][0];
    // Bob learns about the session via the lifecycle broadcast.
    await waitFor(() => bob.store.getState().sessions.has(sessionId));

    alice.controller.attach(sessionId);
    bob.controller.attach(sessionId);

    // Both clients converge on a 2-viewer presence snapshot.
    await waitFor(() => (alice.store.getState().presence.get(sessionId)?.length ?? 0) === 2);
    const names = (alice.store.getState().presence.get(sessionId) ?? []).map((v) => v.name).sort();
    expect(names).toEqual(["Alice", "Bob"]);

    // Alice sends; Bob sees an attributed user_message.
    alice.controller.sendInput(sessionId, "hello team");
    await waitFor(() =>
      (bob.store.getState().transcripts.get(sessionId) ?? []).some(
        (e) =>
          e.event.kind === "user_message" &&
          (e.event.data as { name?: string; text?: string }).text === "hello team",
      ),
    );
    const um = (bob.store.getState().transcripts.get(sessionId) ?? []).find(
      (e) => e.event.kind === "user_message",
    );
    expect(um?.event.data).toEqual({ userId: "u-a", name: "Alice", text: "hello team" });

    // Deduplication: Alice attaching a second connection keeps her as one viewer.
    const alice2 = makeClient(url, "u-a", "Alice");
    await alice2.controller.connect();
    alice2.controller.attach(sessionId);
    // Wait until alice2's own attach has round-tripped (it receives a presence snapshot);
    // dedup means that snapshot still lists exactly 2 distinct users, not 3.
    await waitFor(() => (alice2.store.getState().presence.get(sessionId)?.length ?? 0) > 0);
    expect(alice2.store.getState().presence.get(sessionId)?.length).toBe(2);
    expect(bob.store.getState().presence.get(sessionId)?.length).toBe(2);
  });
});

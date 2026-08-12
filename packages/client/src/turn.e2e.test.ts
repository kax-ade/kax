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

describe("turn-lock end-to-end", () => {
  it("broadcasts the holder, lets a non-holder still send, and auto-releases on idle", async () => {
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
    // Short lease so the idle auto-release is observable.
    const manager = new SessionManager({ registry, turnTimeoutMs: 80 });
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
    await waitFor(() => bob.store.getState().sessions.has(sessionId));

    alice.controller.attach(sessionId);
    bob.controller.attach(sessionId);

    // Alice takes the keyboard; both clients see her as holder.
    alice.controller.acquireTurn(sessionId);
    await waitFor(() => bob.store.getState().turns.get(sessionId)?.holder?.userId === "u-a");
    expect(alice.store.getState().turns.get(sessionId)?.holder?.name).toBe("Alice");

    // Advisory: Bob can STILL send while Alice holds the turn.
    bob.controller.sendInput(sessionId, "bob speaks");
    await waitFor(() =>
      (bob.store.getState().transcripts.get(sessionId) ?? []).some(
        (e) =>
          e.event.kind === "user_message" &&
          (e.event.data as { text?: string }).text === "bob speaks",
      ),
    );

    // Idle lease (80ms) auto-releases; both clients converge on a free turn.
    await waitFor(() => bob.store.getState().turns.get(sessionId)?.holder === null);
    expect(alice.store.getState().turns.get(sessionId)?.holder).toBeNull();
  });
});

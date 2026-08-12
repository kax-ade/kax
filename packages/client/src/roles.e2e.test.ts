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
function roleOf(store: ReturnType<typeof createSessionStore>, sessionId: string, userId: string) {
  return (store.getState().presence.get(sessionId) ?? []).find((v) => v.userId === userId)?.role;
}
function userMessages(store: ReturnType<typeof createSessionStore>, sessionId: string) {
  return (store.getState().transcripts.get(sessionId) ?? []).filter((e) => e.event.kind === "user_message");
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

describe("roles end-to-end", () => {
  it("owner can demote a collaborator to observer (blocking their send) and promote back", async () => {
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
    await waitFor(() => bob.store.getState().sessions.has(sessionId));

    alice.controller.openSession(sessionId);
    bob.controller.openSession(sessionId);

    // Alice is owner; Bob defaults to collaborator.
    await waitFor(() => roleOf(bob.store, sessionId, "u-a") === "owner" && roleOf(bob.store, sessionId, "u-b") === "collaborator");

    // Bob (collaborator) can send.
    bob.controller.sendInput(sessionId, "bob first");
    await waitFor(() => userMessages(bob.store, sessionId).some((e) => (e.event.data as { text?: string }).text === "bob first"));

    // Alice demotes Bob to observer; both clients see the new role.
    alice.controller.grantRole(sessionId, "u-b", "observer");
    await waitFor(() => roleOf(bob.store, sessionId, "u-b") === "observer");

    // Bob's send is now rejected: no new user_message; Bob receives an error.
    const before = userMessages(bob.store, sessionId).length;
    bob.controller.sendInput(sessionId, "bob blocked");
    await waitFor(() =>
      (bob.store.getState().transcripts.get(sessionId) ?? []).some(
        (e) => e.event.kind === "error" && /observer/i.test(String((e.event.data as { message?: string }).message ?? "")),
      ),
    );
    expect(userMessages(bob.store, sessionId).length).toBe(before);

    // Alice promotes Bob back; he can send again.
    alice.controller.grantRole(sessionId, "u-b", "collaborator");
    await waitFor(() => roleOf(bob.store, sessionId, "u-b") === "collaborator");
    bob.controller.sendInput(sessionId, "bob again");
    await waitFor(() => userMessages(bob.store, sessionId).some((e) => (e.event.data as { text?: string }).text === "bob again"));
  });
});

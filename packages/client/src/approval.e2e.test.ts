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

function resolvedIn(store: ReturnType<typeof createSessionStore>, sessionId: string, requestId: string) {
  return (store.getState().transcripts.get(sessionId) ?? []).find(
    (e) => e.event.kind === "approval_resolved" && (e.event.data as { requestId?: string }).requestId === requestId,
  );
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

describe("multi-viewer approval end-to-end", () => {
  it("attributes the decision, ignores the loser, and replays for late-joiners", async () => {
    // Scripted adapter emits one permission_request when the session starts.
    const fake = new FakeAdapter({
      scripted: [{ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } }],
      // Kept alive across the approval round-trip: a stream that closes in the same tick as the
      // request is a CLI that exited holding it, and the daemon withdraws a departed agent's
      // questions rather than letting a decision be recorded against nothing.
      keepOpen: true,
    });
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

    // Both viewers see the pending permission_request.
    await waitFor(() =>
      (bob.store.getState().transcripts.get(sessionId) ?? []).some((e) => e.event.kind === "permission_request"),
    );

    // Alice approves; both clients see the resolution attributed to Alice.
    alice.controller.decide(sessionId, "r-1", "allow");
    await waitFor(() => !!resolvedIn(bob.store, sessionId, "r-1"));
    const ev = resolvedIn(alice.store, sessionId, "r-1");
    expect(ev && (ev.event.data as { name: string; decision: string })).toMatchObject({ name: "Alice", decision: "allow" });

    // Bob's late duplicate decision is ignored - still exactly one approval_resolved.
    bob.controller.decide(sessionId, "r-1", "deny");
    await new Promise((r) => setTimeout(r, 50));
    const count = (bob.store.getState().transcripts.get(sessionId) ?? []).filter(
      (e) => e.event.kind === "approval_resolved" && (e.event.data as { requestId?: string }).requestId === "r-1",
    ).length;
    expect(count).toBe(1);

    // A late-joiner replays the resolution on attach.
    const carol = makeClient(url, "u-c", "Carol");
    await carol.controller.connect();
    carol.controller.openSession(sessionId);
    await waitFor(() => !!resolvedIn(carol.store, sessionId, "r-1"));
    expect((resolvedIn(carol.store, sessionId, "r-1")!.event.data as { name: string }).name).toBe("Alice");
  });
});

import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import type { JoinedServer } from "../store/context.js";
import { createSessionStore } from "../store/store.js";
import { useRememberedSession } from "./useRememberedSession.js";

const SERVER: JoinedServer = {
  serverId: "http://relay.test#u-1",
  relayUrl: "http://relay.test",
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "Yihao",
};

const ONE = { contextId: SERVER.serverId, workspaceId: "w-1" };
const TWO = { contextId: SERVER.serverId, workspaceId: "w-2" };

function session(sessionId: string): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd: "/repo",
    name: sessionId,
    status: "running",
    startedAt: "2026-08-20T10:00:00Z",
    lastSeq: -1,
    state: "alive",
  };
}

function mount() {
  const store = createSessionStore();
  store.getState().addServer(SERVER);
  store.getState().ensureContextForServer(SERVER);
  function Probe() {
    useRememberedSession();
    return null;
  }
  render(
    <AppProvider value={{ store, controller: {} as unknown as Controller }}>
      <Probe />
    </AppProvider>,
  );
  return store;
}

/**
 * The case the store cannot handle on its own.
 *
 * `setActiveProjectKey` restores a session synchronously (covered in `store.selection.test.ts`),
 * but `setActiveScope` cannot: a workspace switch redials, so the target's roster is empty at the
 * moment the scope changes. Everything below is about what happens when it finally arrives.
 */
describe("useRememberedSession", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("selects the remembered session when the roster arrives after the switch", async () => {
    const store = mount();
    store.getState().setActiveScope(ONE);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    store.getState().setActiveProjectKey("org:p-1");
    store.getState().setActiveSession("s-1");

    // The switch away and back, with no roster in the target - which is what a redial looks like
    // from here.
    store.getState().setActiveScope(TWO);
    store.getState().setActiveScope(ONE);
    expect(store.getState().activeSessionId).toBeUndefined();
    expect(store.getState().activeProjectKey).toBe("org:p-1");

    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });

    await waitFor(() => expect(store.getState().activeSessionId).toBe("s-1"));
  });

  it("waits for the session it remembers rather than taking whatever arrived", async () => {
    const store = mount();
    store.getState().setActiveScope(ONE);
    store.getState().setActiveProjectKey("org:p-1");
    // Remembered while its machine is unreachable, which is the state a reload from storage lands
    // in: a slot naming a session no roster has ever carried in this window.
    store.getState().setActiveSession("s-2");
    store.getState().setActiveScope(TWO);
    store.getState().setActiveScope(ONE);

    // One machine reports in, and it is not the one holding `s-2`.
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    await waitFor(() => expect(store.getState().sessions.has("s-1")).toBe(true));
    expect(store.getState().activeSessionId).toBeUndefined();

    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-2")] });
    await waitFor(() => expect(store.getState().activeSessionId).toBe("s-2"));
  });

  it("stays out of the way while something is already selected", async () => {
    const store = mount();
    store.getState().setActiveScope(ONE);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1"), session("s-2")] });
    store.getState().setActiveProjectKey("org:p-1");
    store.getState().setActiveSession("s-1");
    store.getState().setActiveSession("s-2");

    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1"), session("s-2")] });

    await waitFor(() => expect(store.getState().sessions.size).toBe(2));
    expect(store.getState().activeSessionId).toBe("s-2");
  });

  it("does not put back a session the user deselected", async () => {
    const store = mount();
    store.getState().setActiveScope(ONE);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    store.getState().setActiveProjectKey("org:p-1");
    store.getState().setActiveSession("s-1");

    store.getState().setActiveSession(undefined);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });

    await waitFor(() => expect(store.getState().sessions.size).toBe(1));
    expect(store.getState().activeSessionId).toBeUndefined();
  });

  it("restores each workspace's own session, not the one next door", async () => {
    const store = mount();
    store.getState().setActiveScope(ONE);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1"), session("s-2")] });
    store.getState().setActiveSession("s-1");
    store.getState().setActiveScope(TWO);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1"), session("s-2")] });
    await waitFor(() => expect(store.getState().activeSessionId).toBeUndefined());
    store.getState().setActiveSession("s-2");

    store.getState().setActiveScope(ONE);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1"), session("s-2")] });
    await waitFor(() => expect(store.getState().activeSessionId).toBe("s-1"));

    store.getState().setActiveScope(TWO);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1"), session("s-2")] });
    await waitFor(() => expect(store.getState().activeSessionId).toBe("s-2"));
  });
});

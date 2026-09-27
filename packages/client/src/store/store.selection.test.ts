import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import type { JoinedServer } from "./context.js";
import { MAX_REMEMBERED_PROJECTS, recallProject, recallSession } from "./selectionMemory.js";
import { createSessionStore } from "./store.js";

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

function storeOnServer() {
  const store = createSessionStore();
  store.getState().addServer(SERVER);
  store.getState().ensureContextForServer(SERVER);
  return store;
}

describe("per-workspace project memory", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("hands a workspace never visited a clean selection instead of the last one's", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().setActiveProjectKey("org:p-1");

    store.getState().setActiveScope(TWO);

    expect(store.getState().activeProjectKey).toBeUndefined();
  });

  it("restores the project a workspace was left on", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().setActiveProjectKey("org:p-1");
    store.getState().setActiveScope(TWO);
    store.getState().setActiveProjectKey("org:p-2");

    store.getState().setActiveScope(ONE);
    expect(store.getState().activeProjectKey).toBe("org:p-1");

    store.getState().setActiveScope(TWO);
    expect(store.getState().activeProjectKey).toBe("org:p-2");
  });

  it("remembers the local context as a scope of its own", () => {
    const store = storeOnServer();
    store.getState().setActiveProjectKey("cwd:d:/repo");
    store.getState().setActiveScope(ONE);
    expect(store.getState().activeProjectKey).toBeUndefined();

    store.getState().setActiveScope({ contextId: "local" });
    expect(store.getState().activeProjectKey).toBe("cwd:d:/repo");
  });

  it("leaves the selection alone when the scope does not actually change", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().setActiveProjectKey("org:p-1");
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    store.getState().setActiveSession("s-1");

    // What a redundant switch looks like: `bootConnect` and the corner both re-assert the scope
    // they are already on, and neither may cost the user their selection.
    store.getState().setActiveScope({ ...ONE });

    expect(store.getState().activeProjectKey).toBe("org:p-1");
    expect(store.getState().activeSessionId).toBe("s-1");
  });

  /**
   * Eviction has to be least-recently-**used**, not least-recently-changed: a scope you enter every
   * day but whose project you settled on long ago stops refreshing its entry otherwise, and scopes
   * opened once can evict it. Raised by an independent review.
   */
  it("refreshes a scope's recency on the way in, not only when its project changes", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().setActiveProjectKey("org:p-1");

    // Fill the cap with scopes visited once each. Without the refresh, ONE is the oldest entry and
    // the first to go.
    for (let index = 0; index < MAX_REMEMBERED_PROJECTS; index += 1) {
      const scope = { contextId: SERVER.serverId, workspaceId: `w-filler-${index}` };
      store.getState().setActiveScope(ONE);
      store.getState().setActiveScope(scope);
      store.getState().setActiveProjectKey(`org:filler-${index}`);
    }

    expect(recallProject(store.getState().selectionMemory, ONE)).toBe("org:p-1");
  });

  it("survives a reload", () => {
    const first = storeOnServer();
    first.getState().setActiveScope(ONE);
    first.getState().setActiveProjectKey("org:p-1");

    const second = createSessionStore();
    expect(recallProject(second.getState().selectionMemory, ONE)).toBe("org:p-1");
  });

  /**
   * The project is **derived** from the focused tab since 2026-09-12, so `setActiveProjectKey` is no
   * longer on any path a user can take. `setDerivedProjectKey` is, and it has to remember.
   *
   * This is the regression these cases exist to catch, and it is not cosmetic: the session slot is
   * keyed `(scope, projectKey)`, so a restart recalls the project first and the conversation in it
   * second. With nothing ever written to the project half, `recallProject` answered nothing for
   * every reader who had never used the retired switcher -- and the chat they left open did not
   * come back.
   */
  it("remembers the project the focused tab derived, and restores it on the next launch", () => {
    const first = storeOnServer();
    first.getState().setActiveScope(ONE);
    first.getState().setDerivedProjectKey("org:p-1");

    expect(recallProject(first.getState().selectionMemory, ONE)).toBe("org:p-1");
    expect(recallProject(createSessionStore().getState().selectionMemory, ONE)).toBe("org:p-1");
  });

  /**
   * A cleared scope is not a forgotten one.
   *
   * Focusing a plugin tab, Settings or the Plugin Store means "no project *right now*" -- a fact
   * about the window. Which project this workspace was last in is a fact about the reader, and
   * erasing it here would make opening Settings cost them their place.
   */
  it("keeps the remembered project when the focused tab has none", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().setDerivedProjectKey("org:p-1");

    store.getState().setDerivedProjectKey(undefined);

    expect(store.getState().activeProjectKey).toBeUndefined();
    expect(recallProject(store.getState().selectionMemory, ONE)).toBe("org:p-1");
  });
});

describe("upgrading from the single global activeProjectKey", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("files the stored key under the scope that launch would have restored", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      servers: [SERVER],
      pinnedWorkspaces: [{ serverId: SERVER.serverId, workspaceId: "w-1" }],
      lastContextId: SERVER.serverId,
      activeProjectKey: "org:p-1",
    }));

    const store = createSessionStore();

    expect(recallProject(store.getState().selectionMemory, ONE)).toBe("org:p-1");
    // Not under Local, which is where the store is constructed and where a naive read would put it.
    expect(recallProject(store.getState().selectionMemory, { contextId: "local" })).toBeUndefined();
  });

  it("files a local-only launch's key under Local", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ activeProjectKey: "cwd:d:/repo" }));
    const store = createSessionStore();
    expect(store.getState().activeProjectKey).toBe("cwd:d:/repo");
  });

  it("stops writing the ungrouped key, so nothing can disagree about which project is active", () => {
    const store = createSessionStore();
    store.getState().setActiveProjectKey("cwd:d:/repo");
    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect(persisted.activeProjectKey).toBeUndefined();
    expect(persisted.selectionMemory).toBeDefined();
  });

  /**
   * A `selectionMemory` that is present but unreadable loads as empty, so gating the migration on
   * the field's *absence* would drop the legacy key and leave it in storage unmigrated - losing the
   * selection on every boot rather than once. Raised by an independent review.
   */
  it("still migrates when the stored memory is present but unreadable", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      activeProjectKey: "cwd:d:/repo",
      selectionMemory: null,
    }));
    expect(createSessionStore().getState().activeProjectKey).toBe("cwd:d:/repo");
  });

  it("writes the upgrade back, so the next boot has nothing left to migrate", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ activeProjectKey: "cwd:d:/repo" }));
    createSessionStore();
    const persisted = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect(persisted.activeProjectKey).toBeUndefined();
    // `machines` rides beside `projects` now — the sidebar remembers which machine each workspace
    // was left on, the way it already remembered the project.
    expect(persisted.selectionMemory).toEqual({ projects: { "local\n": "cwd:d:/repo" }, machines: {}, sessions: {} });
  });

  it("lets live memory win over a stale key left by a downgrade", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({
      activeProjectKey: "cwd:d:/stale",
      selectionMemory: { projects: { "local\n": "cwd:d:/live" }, sessions: {} },
    }));
    expect(createSessionStore().getState().activeProjectKey).toBe("cwd:d:/live");
  });
});

describe("per-project session memory", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("restores the session a project was left on", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1"), session("s-2")] });
    store.getState().setActiveProjectKey("org:p-1");
    store.getState().setActiveSession("s-1");
    store.getState().setActiveProjectKey("org:p-2");
    store.getState().setActiveSession("s-2");

    store.getState().setActiveProjectKey("org:p-1");
    expect(store.getState().activeSessionId).toBe("s-1");

    store.getState().setActiveProjectKey("org:p-2");
    expect(store.getState().activeSessionId).toBe("s-2");
  });

  it("does not name a session the roster does not hold", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    store.getState().setActiveProjectKey("org:p-1");
    store.getState().setActiveSession("s-1");
    store.getState().setActiveProjectKey("org:p-2");

    // The machine that held `s-1` went away while the user was in the other project.
    store.getState().removeMachineSessions("m-1");
    store.getState().setActiveProjectKey("org:p-1");

    expect(store.getState().activeSessionId).toBeUndefined();
    // Kept, not dropped: the machine coming back is what the restore hook retries on.
    expect(recallSession(store.getState().selectionMemory, ONE, "org:p-1")).toBe("s-1");
  });

  it("clears the session on a workspace switch, because the target roster is not loaded yet", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    store.getState().setActiveProjectKey("org:p-1");
    store.getState().setActiveSession("s-1");

    store.getState().setActiveScope(TWO);

    expect(store.getState().activeSessionId).toBeUndefined();
    expect(recallSession(store.getState().selectionMemory, ONE, "org:p-1")).toBe("s-1");
  });

  it("files a session chosen with no project under that scope's default project", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    store.getState().setActiveSession("s-1");

    expect(recallSession(store.getState().selectionMemory, ONE, undefined)).toBe("s-1");
  });

  /**
   * `openSession` is called by the editor-to-session mirror whenever the active tab changes, which
   * includes landing back on the tab that was already active - so this must not be a
   * `localStorage` write. Raised by an independent review.
   */
  it("does not write when the selection is already what it is being set to", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    store.getState().setActiveProjectKey("org:p-1");
    store.getState().setActiveSession("s-1");
    const before = store.getState().selectionMemory;

    store.getState().setActiveSession("s-1");

    expect(store.getState().selectionMemory).toBe(before);
  });

  it("still writes when the session matches but the project's slot does not", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    store.getState().setActiveProjectKey("org:p-1");
    store.getState().setActiveSession("s-1");
    // A project with no slot of its own, reached without the session changing.
    store.getState().setActiveProjectKey("org:p-2");
    store.getState().setActiveSession("s-1");

    expect(recallSession(store.getState().selectionMemory, ONE, "org:p-2")).toBe("s-1");
    expect(recallSession(store.getState().selectionMemory, ONE, "org:p-1")).toBe("s-1");
  });

  it("forgets the slot on a deselection, so nothing puts it back", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    store.getState().setActiveProjectKey("org:p-1");
    store.getState().setActiveSession("s-1");
    store.getState().setActiveSession(undefined);

    expect(recallSession(store.getState().selectionMemory, ONE, "org:p-1")).toBeUndefined();
  });
});

describe("forgetting a server", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("takes that server's selection memory with it and leaves local alone", () => {
    const store = storeOnServer();
    store.getState().setActiveProjectKey("cwd:d:/repo");
    store.getState().setActiveScope(ONE);
    store.getState().setActiveProjectKey("org:p-1");

    store.getState().removeServer(SERVER.serverId);

    expect(recallProject(store.getState().selectionMemory, ONE)).toBeUndefined();
    expect(recallProject(store.getState().selectionMemory, { contextId: "local" })).toBe("cwd:d:/repo");
  });
});

describe("the server the rail shows", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("is remembered when a membership scope is entered, and kept across a hop to local", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    expect(store.getState().lastServerId).toBe(SERVER.serverId);

    store.getState().setActiveScope({ contextId: "local" });
    expect(store.getState().lastServerId).toBe(SERVER.serverId);
  });

  it("is not set by a context id that names no membership", () => {
    const store = createSessionStore();
    store.getState().setActiveScope({ contextId: "http://ghost.test#u-9" });
    expect(store.getState().lastServerId).toBeUndefined();
  });

  it("is cleared when that server is signed out", () => {
    const store = storeOnServer();
    store.getState().setActiveScope(ONE);
    store.getState().removeServer(SERVER.serverId);
    expect(store.getState().lastServerId).toBeUndefined();
  });
});

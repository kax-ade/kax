import { describe, expect, it } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg, ProjectInfo, SessionSummary } from "@cadre/protocol";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";
import type { Engine } from "../engine/engine.js";

/**
 * #944's upgrade, end to end through the controller: an install whose settings predate #944 records
 * the folders it was showing once both of the local daemon's lists are in, and never writes to the
 * daemon to do it.
 */

function fakeEngine(): Engine & { sent: ClientCommandMsg[]; fire: (e: DaemonEventMsg) => void } {
  const handlers = new Set<(e: DaemonEventMsg) => void>();
  const sent: ClientCommandMsg[] = [];
  return {
    sent,
    async connect() {},
    async connectWith() {},
    async disconnect() {},
    send: (c) => { sent.push(c); return true; },
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => true,
    onEvent: (h) => { handlers.add(h); return () => handlers.delete(h); },
    status: () => "connected",
    transportInfo: () => undefined,
    fire: (e) => { for (const h of handlers) h(e); },
  };
}

function session(sessionId: string, cwd: string): SessionSummary {
  return {
    sessionId, machineId: "local", vendor: "claude", cwd, name: "", status: "running",
    startedAt: "2026-09-25T09:00:00.000Z", lastSeq: -1, state: "dead",
  };
}

const REGISTERED: ProjectInfo = {
  projectId: "p-api", machineId: "local", name: "api", path: "/work/api",
  vcs: {
    kind: "none", refKind: "none",
    capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
  },
  defaultRef: undefined, health: "ok",
};

const SESSIONS = [session("a", "/work/api"), session("b", "/scratch/notes"), session("c", "/games/demo")];

function setup(localKeptFolders: readonly string[] | undefined) {
  localStorage.clear();
  const store = createSessionStore();
  store.setState({ localKeptFolders });
  const engine = fakeEngine();
  createController(store, engine);
  return { store, engine };
}

describe("recording an upgraded install's folders (#944)", () => {
  it("waits for both lists, then keeps the unclaimed folders on screen and sends nothing", () => {
    const { store, engine } = setup(undefined);
    engine.fire({ type: "session.list.result", sessions: SESSIONS });
    // The sessions alone would keep `/work/api` as a look-alike of the project the list has not named yet.
    expect(store.getState().localKeptFolders).toBeUndefined();

    engine.fire({ type: "project.list.result", projects: [REGISTERED] });
    expect([...store.getState().localKeptFolders!].sort()).toEqual(["cwd:/games/demo", "cwd:/scratch/notes"]);
    expect(engine.sent.filter((c) => c.type === "project.add")).toEqual([]);
  });

  it("records none for an upgraded install that had no folder to show, which is the new default", () => {
    const { store, engine } = setup(undefined);
    engine.fire({ type: "project.list.result", projects: [] });
    engine.fire({ type: "session.list.result", sessions: [] });
    expect(store.getState().localKeptFolders).toEqual([]);
  });

  it("never records anything on a fresh install, and never rewrites a record", () => {
    const fresh = setup([]);
    fresh.engine.fire({ type: "session.list.result", sessions: SESSIONS });
    fresh.engine.fire({ type: "project.list.result", projects: [] });
    expect(fresh.store.getState().localKeptFolders).toEqual([]);

    const recorded = setup(["cwd:/scratch/notes"]);
    recorded.engine.fire({ type: "session.list.result", sessions: SESSIONS });
    recorded.engine.fire({ type: "project.list.result", projects: [] });
    expect(recorded.store.getState().localKeptFolders).toEqual(["cwd:/scratch/notes"]);
  });

  it("records nothing from a relay context's lists", () => {
    const { store, engine } = setup(undefined);
    store.setState((s) => {
      const contexts = new Map(s.contexts);
      contexts.set("relay-1", { ...s.contexts.get(s.active.contextId)!, kind: "relay" } as never);
      return { contexts, active: { ...s.active, contextId: "relay-1" } };
    });
    engine.fire({ type: "session.list.result", sessions: SESSIONS });
    engine.fire({ type: "project.list.result", projects: [] });
    expect(store.getState().localKeptFolders).toBeUndefined();
  });
});

import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { useSidebarTree } from "./use-sidebar-tree.js";

/**
 * The **derived active project**, which is the one thing in this hook that writes to the store.
 *
 * Everything else it does is `buildSidebarTree`'s, and `sidebar-tree.test.ts` drives that directly
 * without React. What is only testable here is *when* the derivation writes — and every bug this
 * file has caught has been a write that happened at the wrong moment rather than a wrong value.
 */

const PROJECT: ProjectInfo = {
  projectId: "p-1",
  machineId: "m-1",
  name: "cadre",
  path: "C:/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
  },
  health: "ok",
};

function session(sessionId: string): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd: "C:/work/cadre",
    name: sessionId,
    status: "running",
    startedAt: new Date().toISOString(),
    lastSeq: -1,
    state: "alive",
  };
}

function Probe(): null {
  useSidebarTree(Date.now());
  return null;
}

function mount(store: ReturnType<typeof createSessionStore>) {
  render(
    <AppProvider value={{ store, controller: {} as unknown as Controller }}>
      <Probe />
    </AppProvider>,
  );
}

/** A machine and a project, but **no sessions yet** -- the state the first frames after a boot are in. */
function bootingStore() {
  const store = createSessionStore();
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
  ]);
  store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
  return store;
}

describe("the derived active project", () => {
  beforeEach(() => localStorage.clear());

  it("says nothing at all before an editor has reported", () => {
    const store = bootingStore();
    store.getState().setActiveProjectKey("p-1");

    mount(store);

    // `sessionEditorActive` is `undefined` here: the window has just opened. Clearing the key the
    // boot restored would also lose the conversation `useRememberedSession` restores through it.
    expect(store.getState().activeProjectKey).toBe("p-1");
  });

  /**
   * The race an independent review found, and the reason `true` alone is not a licence to clear.
   *
   * The roster, the sessions and the buckets all arrive over the socket, so "a session editor is
   * focused" is true for several frames before the model can place that session. Treating the
   * unresolved key as "no project" wrote `undefined` and then wrote the real key a beat later --
   * two contradictory writes, with `useRememberedSession` racing between them.
   */
  it("holds the restored project while the focused session cannot be placed yet", () => {
    const store = bootingStore();
    store.getState().setActiveProjectKey("p-1");
    // A session editor is focused, and the roster does not carry that session yet.
    store.getState().setActiveSession("s-late");
    store.getState().setSessionEditorActive(true);

    mount(store);

    expect(store.getState().activeProjectKey).toBe("p-1");
  });

  it("derives the project once the session arrives", () => {
    const store = bootingStore();
    store.getState().setActiveSession("s-1");
    store.getState().setSessionEditorActive(true);
    mount(store);
    expect(store.getState().activeProjectKey).toBeUndefined();

    act(() => {
      store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    });

    expect(store.getState().activeProjectKey).toBe("p-1");
  });

  it("clears the project when the focused tab is not a session", () => {
    const store = bootingStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-1")] });
    store.getState().setActiveSession("s-1");
    store.getState().setSessionEditorActive(true);
    mount(store);
    expect(store.getState().activeProjectKey).toBe("p-1");

    // A plugin tab, Settings, the Plugin Store: a real "no project right now".
    act(() => store.getState().setSessionEditorActive(false));

    expect(store.getState().activeProjectKey).toBeUndefined();
  });
});

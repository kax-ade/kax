import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ArchivedPage } from "./ArchivedPage.js";

/**
 * The page archived conversations go to, and **the only place the way back lives**.
 *
 * Unarchiving used to be an item on the row's own `⋯` menu, which worked while `done` merely greyed
 * a row that stayed in the list. Filing one now takes it out, so that menu has no row to hang on --
 * and this page inherits the half of `sidebar-panes.test.tsx`'s archive case that went with it.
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

const RECENT = new Date(Date.now() - 11 * 60_000).toISOString();

function session(sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd: "C:/work/cadre",
    name: sessionId,
    status: "running",
    startedAt: RECENT,
    lastSeq: -1,
    state: "dead",
    ...over,
  };
}

function stubController(): Controller {
  return { setSessionDone: vi.fn(() => true) } as unknown as Controller;
}

function mount(sessions: SessionSummary[]) {
  const store = createSessionStore();
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
  ]);
  store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
  store.getState().applyEvent({ type: "session.list.result", sessions });
  store.getState().setActiveMachineId("m-1");
  const controller = stubController();
  render(
    <AppProvider value={{ store, controller }}>
      <ArchivedPage />
    </AppProvider>,
  );
  return { store, controller };
}

describe("the archive page", () => {
  beforeEach(() => localStorage.clear());

  it("lists what this machine filed, and nothing it did not", () => {
    mount([
      session("s-live", { name: "Fix the transport race" }),
      session("s-filed", { name: "Bump the bundle budget", done: true }),
      // Another machine's archive is not this one's. The page follows the switcher, so a row from
      // elsewhere appearing here would be one box's archive under another box's name.
      session("s-elsewhere", { machineId: "m-2", name: "Reviewed on the laptop", done: true }),
    ]);

    expect(screen.getByText("Bump the bundle budget")).toBeTruthy();
    expect(screen.queryByText("Fix the transport race")).toBeNull();
    expect(screen.queryByText("Reviewed on the laptop")).toBeNull();
  });

  it("offers the way back, and only that", () => {
    const { controller } = mount([session("s-filed", { name: "Bump the bundle budget", done: true })]);

    /*
      The row does not open the session, deliberately: a filed conversation opened from here would
      leave the reader looking at a session the sidebar does not list, with no way to tell that from
      a bug. Restoring it puts it back in the list, and the list is where you open it.
    */
    expect(screen.queryByRole("button", { name: /^open session / })).toBeNull();

    return userEvent.click(screen.getByRole("button", { name: "unarchive session Bump the bundle budget" }))
      .then(() => {
        expect(controller.setSessionDone).toHaveBeenCalledWith("s-filed", false);
      });
  });

  /**
   * The page predicts the daemon's refusal, from the same `setDoneReason` the sidebar's Archive uses.
   *
   * Two surfaces offering opposite halves of one verb is two chances to disagree about whether it
   * will act. Without this an observer got an enabled Unarchive that bounced off the daemon with
   * nothing on screen saying why.
   */
  it("refuses an observer's Unarchive, reachably and with the reason", () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-filed", { name: "Bump the bundle budget", done: true })],
    });
    store.getState().setActiveMachineId("m-1");
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-filed",
      viewers: [{ userId: "u-me", name: "Me", role: "observer", verified: true }],
    });
    const controller = stubController();
    render(
      <AppProvider value={{ store, controller }}>
        <ArchivedPage />
      </AppProvider>,
    );

    const back = screen.getByRole("button", { name: "unarchive session Bump the bundle budget" });
    // `aria-disabled`, never `disabled`: the reason has to stay reachable by the reader who cannot
    // see the greyed ink, and a disabled button leaves the focus order entirely.
    expect(back.getAttribute("aria-disabled")).toBe("true");
    expect(back.hasAttribute("disabled")).toBe(false);
    expect(back.getAttribute("title")).toBeTruthy();
  });

  it("says an empty archive is empty, rather than looking broken", () => {
    mount([session("s-live", { name: "Fix the transport race" })]);

    // A reader who has never filed anything is the common case, so it reads as the ordinary state
    // it is rather than as a page that failed to load.
    expect(screen.getByText(/Nothing archived yet/)).toBeTruthy();
  });
});

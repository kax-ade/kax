import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ArchivedPage } from "./ArchivedPage.js";

/**
 * The page archived conversations go to.
 *
 * Each one is the chat list's own `SessionRow` -- one line, the click opens it, and Unarchive is on
 * the row's hover actions and its `...` menu, as Archive is in the list. Opening one does not
 * unarchive it; *sending a message in it* does, which is the daemon's rule and is covered by
 * `crates/cadre-daemon/tests/session_meta.rs` and `e2e/session-archive.spec.ts`.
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
  return {
    setSessionDone: vi.fn(() => true),
    openSession: vi.fn(),
    renameSession: vi.fn(),
  } as unknown as Controller;
}

function stubOpener() {
  return { openSession: vi.fn(() => Promise.resolve()) };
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
  const opener = stubOpener();
  render(
    <AppProvider value={{ store, controller }}>
      <ArchivedPage opener={opener} />
    </AppProvider>,
  );
  return { store, controller, opener };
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

  it("draws each archived conversation as the chat list's one-line row", () => {
    mount([session("s-filed", { name: "Bump the bundle budget", done: true })]);

    // The row's own button, labelled the way the chat list labels a filed row -- not a bordered card
    // with a second layout of its own.
    const row = screen.getByRole("button", { name: /^open done session Bump the bundle budget, / });
    expect(row.closest("li")?.className).not.toMatch(/\bborder\b/);
    expect(screen.getByRole("list", { name: "archived conversations" })).toBeTruthy();
  });

  it("opens an archived conversation from its row, without unarchiving it", async () => {
    const { controller, opener } = mount([session("s-filed", { name: "Bump the bundle budget", done: true })]);

    await userEvent.click(screen.getByRole("button", { name: /^open done session Bump the bundle budget, / }));

    expect(controller.openSession).toHaveBeenCalledWith("s-filed");
    expect(opener.openSession).toHaveBeenCalledWith("s-filed");
    // Reading it is not continuing it: only a sent message brings it back.
    expect(controller.setSessionDone).not.toHaveBeenCalled();
  });

  it("unarchives explicitly from the row's action", async () => {
    const { controller } = mount([session("s-filed", { name: "Bump the bundle budget", done: true })]);

    await userEvent.click(screen.getByRole("button", { name: "unarchive session Bump the bundle budget" }));

    expect(controller.setSessionDone).toHaveBeenCalledWith("s-filed", false);
    expect(controller.openSession).not.toHaveBeenCalled();
  });

  it("unarchives explicitly from the row's menu", async () => {
    const { controller } = mount([session("s-filed", { name: "Bump the bundle budget", done: true })]);

    await userEvent.click(screen.getByRole("button", { name: "more actions for Bump the bundle budget" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "unarchive session Bump the bundle budget" }));

    expect(controller.setSessionDone).toHaveBeenCalledWith("s-filed", false);
  });

  it("tells the reader that sending a message brings a conversation back", () => {
    mount([session("s-filed", { name: "Bump the bundle budget", done: true })]);

    expect(screen.getByText(/Sending a message in it moves it back to the chat list/)).toBeTruthy();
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
        <ArchivedPage opener={stubOpener()} />
      </AppProvider>,
    );

    const back = screen.getByRole("button", { name: "unarchive session Bump the bundle budget" });
    // `aria-disabled`, never `disabled`: the reason has to stay reachable by the reader who cannot
    // see the greyed ink, and a disabled button leaves the focus order entirely.
    expect(back.getAttribute("aria-disabled")).toBe("true");
    expect(back.hasAttribute("disabled")).toBe(false);
    expect(document.getElementById(back.getAttribute("aria-describedby") ?? "")?.textContent).toBeTruthy();
  });

  it("says an empty archive is empty, rather than looking broken", () => {
    mount([session("s-live", { name: "Fix the transport race" })]);

    // A reader who has never filed anything is the common case, so it reads as the ordinary state
    // it is rather than as a page that failed to load.
    expect(screen.getByText(/Nothing archived yet/)).toBeTruthy();
  });
});

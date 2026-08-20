import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineInfo, ProjectInfo } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { DraftPanel } from "./DraftPanel.js";

/**
 * The composer that replaced the spawn dialog (design 2026-08-21 §3.6).
 *
 * The three claims that have to hold, and which the dialog had no equivalent of:
 *
 * 1. Send stays dead until folder, provider, model **and** some text all exist, with one neutral line
 *    saying which is missing (D7).
 * 2. The typed text travels with the spawn as its first message, because `SpawnArgs` has no field for
 *    it and the daemon has no queue.
 * 3. A spawn that fails leaves the draft and its text exactly as they were (D6). This is the whole
 *    reason the text is persisted rather than sent optimistically.
 */

const STUDIO: MachineInfo = {
  machineId: "m-1", name: "Studio", online: true,
  capabilities: ["claude", "codex"], lastSeenAt: "2026-06-15T09:00:00.000Z",
};

const PROJECT: ProjectInfo = {
  projectId: "p-1",
  machineId: "m-1",
  name: "cadre",
  path: "C:/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: {
      isolation: "worktree", branches: true, aheadBehind: true,
      merge: true, fileStatus: true, stage: true, needsConnection: false,
    },
  },
  defaultRef: "main",
  health: "ok",
};

/** A plain directory: no isolation, so no fourth control. */
const NOTES: ProjectInfo = {
  ...PROJECT,
  projectId: "p-2",
  name: "notes",
  path: "C:/work/notes",
  vcs: {
    kind: "none",
    refKind: "none",
    capabilities: {
      isolation: "none", branches: false, aheadBehind: false,
      merge: false, fileStatus: false, stage: false, needsConnection: false,
    },
  },
  defaultRef: undefined,
};

function stubController(over: Partial<Controller> = {}): Controller {
  return {
    spawnTo: vi.fn(),
    addDaemonProject: vi.fn(async () => ({ projectId: "p-new", path: "C:/picked" })),
    createCheckout: vi.fn(async () => ({ checkoutId: "co-new" })),
    deleteCheckout: vi.fn(async () => {}),
    ...over,
  } as unknown as Controller;
}

function setup(options: { projects?: ProjectInfo[]; controller?: Controller } = {}) {
  const store = createSessionStore();
  store.getState().setMachines([STUDIO]);
  store.getState().applyEvent({ type: "project.list.result", projects: options.projects ?? [PROJECT] });
  const controller = options.controller ?? stubController();
  render(
    <AppProvider value={{ store, controller }}>
      <DraftPanel machineId="m-1" />
    </AppProvider>,
  );
  return { store, controller };
}

/** Pick an option out of a Radix select by its visible text. */
async function choose(user: ReturnType<typeof userEvent.setup>, control: RegExp, option: string | RegExp) {
  await user.click(screen.getByLabelText(control));
  await user.click(await screen.findByText(option));
}

const send = () => screen.getByLabelText("start chat") as HTMLButtonElement;
const message = () => screen.getByLabelText("message") as HTMLTextAreaElement;

beforeEach(() => localStorage.clear());

describe("the strip gates Send", () => {
  it("creates the machine's draft on mount, with nothing chosen and Send dead", () => {
    const { store } = setup();

    expect(store.getState().drafts["m-1"]).toEqual({ machineId: "m-1" });
    expect(send().disabled).toBe(true);
    expect(screen.getByText("Choose a folder to work in.")).toBeDefined();
  });

  /**
   * The four-step walk. Each assertion is the *previous* control having been accepted, which is what
   * makes this one test rather than four that could each pass on a permanently dead button.
   */
  it("stays disabled until folder, provider, model and text all exist", async () => {
    const user = userEvent.setup();
    setup();

    await choose(user, /folder/i, "C:/work/cadre");
    expect(send().disabled).toBe(true);
    expect(screen.getByText("Choose a provider.")).toBeDefined();

    await choose(user, /provider/i, "claude");
    expect(send().disabled).toBe(true);
    expect(screen.getByText("Choose a model.")).toBeDefined();

    await choose(user, /model/i, "Default");
    expect(send().disabled).toBe(true);
    expect(screen.getByText("Write a message to start the chat.")).toBeDefined();

    await user.type(message(), "port the shell subsystem");
    expect(send().disabled).toBe(false);
    // Nothing left to explain, so nothing is said. A "ready" note would be the absence of a note.
    // Asserted against `aria-describedby` rather than against the text: the empty body above says
    // "Choose a folder, a provider and a model…" for the whole life of the pane, so a text query
    // would match that sentence and pass on a reason line that was still there.
    expect(message().getAttribute("aria-describedby")).toBeNull();
  });

  /** The fourth control exists only for a folder whose VCS can isolate (D9). */
  it("offers the worktree control only for a folder that can hold one", async () => {
    const user = userEvent.setup();
    setup({ projects: [PROJECT, NOTES] });

    await choose(user, /folder/i, "C:/work/notes");
    expect(screen.queryByLabelText(/run in/i)).toBeNull();

    await choose(user, /folder/i, "C:/work/cadre");
    expect(screen.getByLabelText(/run in/i)).toBeDefined();
  });

  /**
   * A machine that cannot launch the chosen provider. Reachable from a persisted draft naming a vendor
   * whose CLI has since gone, which is why the strip does not silently switch it.
   */
  it("reports an unrunnable provider as a note, not as a missing control", () => {
    const store = createSessionStore();
    store.getState().setMachines([{
      ...STUDIO,
      capabilities: ["codex"],
      unavailable: [{ vendor: "claude", reason: "no claude.exe on PATH" }],
    }]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
    store.getState().setDraft("m-1", { path: PROJECT.path, vendor: "claude", model: "default", text: "go" });
    render(
      <AppProvider value={{ store, controller: stubController() }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );

    expect(send().disabled).toBe(true);
    expect(screen.getByRole("note", { name: "spawn unavailable, no usable cli" }).textContent)
      .toMatch(/no claude\.exe on PATH/);
  });
});

describe("send", () => {
  it("delivers the typed text as the session's first message", async () => {
    const user = userEvent.setup();
    const { controller } = setup();

    await choose(user, /folder/i, "C:/work/cadre");
    await choose(user, /provider/i, "claude");
    await choose(user, /model/i, "Default");
    await user.type(message(), "port the shell subsystem");
    await user.click(send());

    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "worktree.new", projectId: "p-1", base: "main" },
      "claude",
      {},
      "m-1",
      "port the shell subsystem",
    );
  });

  /**
   * **One draft, one spawn.**
   *
   * `busy` alone did not give that: it clears when `sendDraft` returns, which is when the spawn is on
   * the wire and not when it is answered, so across a relay's latency Send re-armed itself over a
   * draft that was already spawning. Two clicks meant two sessions, each handed a copy of the same
   * message - which is the one duplicate a person cannot undo, because an agent has already started
   * on it twice.
   */
  it("cannot be sent twice while the spawn it started is unanswered", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([STUDIO]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
    store.getState().setDraft("m-1", {
      path: PROJECT.path, vendor: "claude", model: "default", text: "once",
    });
    const controller = stubController();
    render(
      <AppProvider value={{ store, controller }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );

    await user.click(send());
    // The draft is deliberately still in the store: the controller retires it on the `created`, which
    // has not arrived. So this is exactly the window a second click used to fall into.
    expect(store.getState().drafts["m-1"]).toBeDefined();
    expect(send().disabled).toBe(true);

    await user.click(send());
    await user.type(message(), "{Enter}");

    expect(controller.spawnTo).toHaveBeenCalledTimes(1);
  });

  /** Enter sends, which is the contract a live session's composer gives (`submitMode="enter"`). */
  it("sends on Enter and breaks the line on Shift+Enter", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([STUDIO]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
    store.getState().setDraft("m-1", { path: PROJECT.path, vendor: "claude", model: "default" });
    const controller = stubController();
    render(
      <AppProvider value={{ store, controller }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );

    await user.type(message(), "first{Shift>}{Enter}{/Shift}second");
    expect(controller.spawnTo).not.toHaveBeenCalled();
    expect(message().value).toBe("first\nsecond");

    await user.type(message(), "{Enter}");
    expect(controller.spawnTo).toHaveBeenCalledWith(
      expect.anything(), "claude", {}, "m-1", "first\nsecond",
    );
  });

  /**
   * **The reason the text is persisted at all.** `addDaemonProject` can succeed and `createCheckout`
   * fail, and the one thing that must not be lost in that window is what the person wrote. Nothing in
   * the panel clears the draft; the controller retires it on the `created` that proves the message
   * landed somewhere.
   */
  it("leaves the draft and its text intact when the spawn fails", async () => {
    const user = userEvent.setup();
    const controller = stubController({
      addDaemonProject: vi.fn(async () => { throw new Error("the daemon refused the path"); }),
    });
    const store = createSessionStore();
    store.getState().setMachines([STUDIO]);
    // A checkout with no daemon project, so Send has to write before it can spawn - which is the
    // only shape in which a spawn can fail halfway.
    store.getState().applyEvent({ type: "project.list.result", projects: [] });
    store.getState().setOrgTree({
      workspaces: [{
        workspaceId: "ws-1", name: "core", role: "owner", createdAt: "2026-08-10T00:00:00.000Z",
        projects: [{
          projectId: "org-1", workspaceId: "ws-1", name: "cadre", createdAt: "2026-08-10T00:00:00.000Z",
          checkouts: [{
            checkoutId: "co-1", projectId: "org-1", machineId: "m-1", path: "C:/work/cadre",
            daemonProjectId: null, createdAt: "2026-08-10T00:00:00.000Z",
          }],
        }],
      }],
    });
    store.getState().setDraft("m-1", {
      path: "C:/work/cadre", vendor: "claude", model: "default", text: "words worth keeping",
    });
    render(
      <AppProvider value={{ store, controller }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );

    await user.click(send());

    expect(controller.spawnTo).not.toHaveBeenCalled();
    // The draft, whole: the selections and the message are all still there.
    expect(store.getState().drafts["m-1"]).toMatchObject({
      path: "C:/work/cadre", vendor: "claude", model: "default", text: "words worth keeping",
    });
    // And still on screen, in the field, which is where the reader can act on it.
    expect(message().value).toBe("words worth keeping");
    expect(screen.getByRole("alert").textContent).toContain("the daemon refused the path");
    // Re-armed: a Send that stayed dead after a failure would make the retry impossible.
    expect(send().disabled).toBe(false);
  });
});

describe("the draft itself", () => {
  it("persists every keystroke, so the text survives the pane being torn down", async () => {
    const user = userEvent.setup();
    const { store } = setup();

    await user.type(message(), "half a thought");

    expect(store.getState().drafts["m-1"]?.text).toBe("half a thought");
  });

  /** Changing folder drops the worktree choice: an id from one repository names nothing in the next. */
  it("forgets the worktree choice when the folder changes", async () => {
    const user = userEvent.setup();
    const { store } = setup({ projects: [PROJECT, NOTES] });
    store.getState().setDraft("m-1", { path: PROJECT.path, runIn: "worktree.existing:w-9" });

    await choose(user, /folder/i, "C:/work/notes");

    expect(store.getState().drafts["m-1"]?.runIn).toBeUndefined();
  });

  /**
   * Discard means gone, not blank.
   *
   * The pane mints a draft when it finds none, because a reload reopens the tab from the persisted
   * layout before anything has put one back. That effect has to know the difference between "not
   * created yet" and "retired", or discarding would put an empty draft straight back in the tab the
   * reader just emptied - and a fresh placeholder row under the machine with it.
   */
  it("discards the draft and does not mint another one", async () => {
    const user = userEvent.setup();
    const { store } = setup();
    await user.type(message(), "never mind");

    await user.click(screen.getByLabelText("discard this draft"));

    expect(store.getState().drafts["m-1"]).toBeUndefined();
  });

  /**
   * The same trap on the other route, and the one that would have been visible on every send: the
   * controller retires the draft on the `created` that delivers the message, which is *after* Send
   * returns. Without the same guard the pane would mint a replacement one render later, and the row
   * the real session was supposed to replace would come straight back.
   */
  it("does not mint a replacement when the spawn retires the draft", async () => {
    const user = userEvent.setup();
    const { store, controller } = setup();

    await choose(user, /folder/i, "C:/work/cadre");
    await choose(user, /provider/i, "claude");
    await choose(user, /model/i, "Default");
    await user.type(message(), "off we go");
    await user.click(send());
    expect(controller.spawnTo).toHaveBeenCalled();

    // What the controller does when the `created` answering that spawn arrives.
    await act(async () => {
      store.getState().discardDraft("m-1");
    });

    expect(store.getState().drafts["m-1"]).toBeUndefined();
  });
});

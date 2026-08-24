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

/**
 * Pick an option out of a Radix select.
 *
 * Scoped to `role="option"` rather than to any matching text, because the trigger displays the
 * current value: now that a draft opens *already in a folder*, `findByText` matched both the trigger
 * and the menu entry and every one of these calls became ambiguous. Asking for the option is also
 * what the reader does.
 */
async function choose(user: ReturnType<typeof userEvent.setup>, control: RegExp, option: string | RegExp) {
  await user.click(screen.getByLabelText(control));
  await user.click(await screen.findByRole("option", { name: option }));
}

const send = () => screen.getByLabelText("start chat") as HTMLButtonElement;
const message = () => screen.getByLabelText("message") as HTMLTextAreaElement;

beforeEach(() => localStorage.clear());

describe("the strip gates Send", () => {
  /*
    The draft arrives **already in a folder**, and Send is still dead.

    It used to arrive pointing nowhere, which made every new chat begin by opening a menu -- including
    for the one folder the machine has. Choosing is still required for provider, model and text, so
    the gate this file is about is untouched; what changed is that the question with an obvious answer
    is answered.
  */
  it("creates the machine's draft on mount, already in a folder, with Send dead", () => {
    const { store } = setup();

    // The *draft* is still empty -- a default is not an answer, and writing one would make every
    // untouched pane durable (see `fallbackPath`). What changed is what it resolves to.
    expect(store.getState().drafts["m-1"]).toEqual({ machineId: "m-1" });
    expect(screen.getByLabelText(/folder/i).textContent).toContain(PROJECT.path);
    expect(send().disabled).toBe(true);
    // The folder is no longer what is missing, so the reason names the next thing that is.
    expect(screen.queryByText("Choose a folder to work in.")).toBeNull();
  });

  it("leaves the draft pointing nowhere when the machine has no folder to offer", () => {
    const { store } = setup({ projects: [] });

    expect(store.getState().drafts["m-1"]).toEqual({ machineId: "m-1" });
    expect(screen.getByText("Choose a folder to work in.")).toBeDefined();
  });

  /*
    The remembered folder wins over "the first one in the list", which is the entire point: the list
    is ordered by what the machine holds, and the reader's own last choice is the better guess.
  */
  it("opens in the folder this machine's chats were last pointed at", () => {
    const store = createSessionStore();
    store.getState().setMachines([STUDIO]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT, NOTES] });
    store.getState().setDraft("m-1", { path: NOTES.path });
    store.getState().discardDraft("m-1");

    render(
      <AppProvider value={{ store, controller: stubController() }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );

    expect(screen.getByLabelText(/folder/i).textContent).toContain(NOTES.path);
  });

  /** A folder the machine no longer registers cannot be resolved, so it must not be applied. */
  it("falls back to the folder list when the remembered folder is gone", () => {
    const store = createSessionStore();
    store.getState().setMachines([STUDIO]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
    store.getState().setDraft("m-1", { path: "C:/work/unregistered-since" });
    store.getState().discardDraft("m-1");

    render(
      <AppProvider value={{ store, controller: stubController() }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );

    expect(screen.getByLabelText(/folder/i).textContent).toContain(PROJECT.path);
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

/**
 * A folder on **another** machine, which is one control doing two jobs.
 *
 * Folding the machine choice into the folder choice is what let the row drop a control, and it means
 * a folder elsewhere cannot be pointed at from here - a draft's `path` is always a path on the
 * machine whose draft it is. So choosing one *moves the whole draft*: the writing, the provider and
 * the model travel; `run in` does not, because a worktree id from one machine names nothing on the
 * next. The trap the tests here exist for is the mint effect - discarding a draft while its pane is
 * still mounted is exactly the condition that mints a fresh one.
 */
describe("a folder on another machine", () => {
  const LAPTOP: MachineInfo = {
    machineId: "m-2", name: "Laptop", online: true,
    capabilities: ["claude", "codex"], lastSeenAt: "2026-06-15T09:00:00.000Z",
  };

  /** Same shape as {@link NOTES}, on the other machine. Its path is unique, so `choose` stays exact. */
  const LAPTOP_NOTES: ProjectInfo = { ...NOTES, projectId: "p-3", machineId: "m-2", path: "D:/laptop/notes" };

  function twoMachines(over: { target?: Partial<Record<string, unknown>>; text?: string } = {}) {
    const store = createSessionStore();
    store.getState().setMachines([STUDIO, LAPTOP]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT, LAPTOP_NOTES] });
    store.getState().setDraft("m-1", {
      path: PROJECT.path, vendor: "codex", model: "gpt-5", runIn: "worktree.existing:w-9",
      ...(over.text === undefined ? { text: "carry me over" } : over.text === "" ? {} : { text: over.text }),
    });
    if (over.target !== undefined) store.getState().setDraft("m-2", over.target);
    const controller = stubController();
    render(
      <AppProvider value={{ store, controller }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );
    return { store, controller };
  }

  it("moves the writing and the selections, drops the worktree, and mints nothing behind it", async () => {
    const user = userEvent.setup();
    const { store } = twoMachines();

    await choose(user, /folder/i, "D:/laptop/notes");

    expect(store.getState().drafts["m-2"]).toMatchObject({
      machineId: "m-2", path: "D:/laptop/notes", vendor: "codex", model: "gpt-5", text: "carry me over",
    });
    // The id belonged to a repository on the machine we left. Carried over, the daemon would refuse
    // the spawn naming a worktree nobody typed.
    expect(store.getState().drafts["m-2"]?.runIn).toBeUndefined();
    // And the one the mint effect would put back if `finished` were not set first.
    expect(store.getState().drafts["m-1"]).toBeUndefined();
  });

  /**
   * The destructive case, and the only one that gets a dialog. Drafts are durable and per machine, so
   * a move onto a machine that already holds writing throws that writing away - the one outcome here
   * that cannot be undone. Everything else moves silently, because a confirm that always appears is
   * one people learn to click through.
   */
  it("asks before replacing an unsent chat on the target, and Cancel changes nothing", async () => {
    const user = userEvent.setup();
    const { store } = twoMachines({ target: { machineId: "m-2", text: "somebody else's half-written thought" } });

    await choose(user, /folder/i, "D:/laptop/notes");

    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(store.getState().drafts["m-1"]?.text).toBe("carry me over");
    expect(store.getState().drafts["m-2"]?.text).toBe("somebody else's half-written thought");
  });

  it("replaces it once that is confirmed", async () => {
    const user = userEvent.setup();
    const { store } = twoMachines({ target: { machineId: "m-2", text: "somebody else's half-written thought" } });

    await choose(user, /folder/i, "D:/laptop/notes");
    await user.click(screen.getByRole("button", { name: "Move and replace" }));

    expect(store.getState().drafts["m-2"]?.text).toBe("carry me over");
    expect(store.getState().drafts["m-1"]).toBeUndefined();
  });

  /*
    **The dialog is for a collision, and a collision needs writing on both sides.**

    It used to fire whenever the target held *content*, and `hasContent` counted a folder or a model
    as content -- so switching from a draft you had not typed into, onto a machine whose draft merely
    had a folder chosen, asked permission to destroy nothing. A confirm that appears when there is
    nothing to lose is one people learn to click through, which is what makes the one that matters
    ineffective.
  */
  it("does not ask when this draft has no writing, and leaves the target's writing alone", async () => {
    const user = userEvent.setup();
    const { store } = twoMachines({
      text: "",
      target: { machineId: "m-2", text: "somebody else's half-written thought" },
    });

    await choose(user, /folder/i, "D:/laptop/notes");

    expect(screen.queryByRole("dialog")).toBeNull();
    // The folder was applied, and the writing that was already there survived it: nothing was lost on
    // either side, which is what makes the missing dialog honest rather than merely quieter.
    expect(store.getState().drafts["m-2"]).toMatchObject({
      path: "D:/laptop/notes", text: "somebody else's half-written thought",
    });
  });

  it("does not ask when the target holds only a folder, which is not writing", async () => {
    const user = userEvent.setup();
    const { store } = twoMachines({ target: { machineId: "m-2", path: "D:/laptop/notes", model: "gpt-5" } });

    await choose(user, /folder/i, "D:/laptop/notes");

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(store.getState().drafts["m-2"]?.text).toBe("carry me over");
  });

  /** An empty draft on the target is not writing, so there is nothing to warn about. */
  it("does not ask when the target's draft is empty", async () => {
    const user = userEvent.setup();
    const { store } = twoMachines({ target: { machineId: "m-2" } });

    await choose(user, /folder/i, "D:/laptop/notes");

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(store.getState().drafts["m-2"]?.text).toBe("carry me over");
  });
});

/**
 * The quick-start chips, which are the recent folders and nothing else.
 *
 * Their whole value is offering the folder the reader was in *before* this one, so they are drawn
 * from every session the store holds rather than from the chat list's hosts - those are scoped to
 * the active project entry, which is the one folder a chip must never be.
 */
describe("recent folders", () => {
  function withSessions() {
    const store = createSessionStore();
    store.getState().setMachines([STUDIO]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT, NOTES] });
    for (const [sessionId, cwd, startedAt] of [
      ["s-notes", "C:/work/notes", "2026-06-15T09:30:00.000Z"],
      ["s-elsewhere", "C:/somewhere/nobody/registered", "2026-06-15T09:40:00.000Z"],
    ] as const) {
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId, change: "created",
        summary: {
          sessionId, machineId: "m-1", vendor: "claude", cwd, name: sessionId, status: "running",
          startedAt, lastSeq: -1, state: "alive", tracked: true,
        },
      });
    }
    render(
      <AppProvider value={{ store, controller: stubController() }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );
    return { store };
  }

  it("sets the folder from a chip, and offers none for a directory the picker does not hold", async () => {
    const user = userEvent.setup();
    const { store } = withSessions();

    // The newest session's cwd is not a registered folder, so it is not a chip: setting `draft.path`
    // to it would resolve to nothing and leave the folder control showing its placeholder.
    expect(screen.queryByLabelText(/somewhere\/nobody\/registered/)).toBeNull();

    await user.click(screen.getByLabelText("use C:/work/notes on Studio"));

    expect(store.getState().drafts["m-1"]?.path).toBe("C:/work/notes");
  });

  /** A chip that changes nothing reads as broken, so the folder already chosen is not offered. */
  it("drops the chip for the folder that is already chosen", async () => {
    const user = userEvent.setup();
    const { store } = withSessions();

    await user.click(screen.getByLabelText("use C:/work/notes on Studio"));

    expect(store.getState().drafts["m-1"]?.path).toBe("C:/work/notes");
    expect(screen.queryByLabelText("use C:/work/notes on Studio")).toBeNull();
  });
});

/**
 * The paperclip, whose whole behaviour is a function of *where the bytes would go*.
 *
 * An attachment is written into the session's own working directory and named in the message by its
 * path, so the control is dead until that directory is knowable - and `run in: new worktree`, which
 * is the default for any repository that can isolate, is precisely the case where it is not. The
 * reason rides on the control rather than in the reason line below the card: that line is about why
 * the *chat* cannot start, and this does not stop it starting.
 */
describe("attachments", () => {
  const WORKTREES = [
    {
      worktreeId: "wt-main", projectId: "p-1", ref: "main", path: "C:/work/cadre", isPrimary: true,
      status: { state: "clean" as const, changedFiles: 0 }, lastActivityAt: "2026-06-15T09:00:00.000Z",
    },
    {
      worktreeId: "wt-side", projectId: "p-1", ref: "feat/side", path: "C:/work/cadre-side", isPrimary: false,
      status: { state: "clean" as const, changedFiles: 0 }, lastActivityAt: "2026-06-15T09:10:00.000Z",
    },
  ];

  function withWorktrees(draft: Record<string, unknown>, controller = stubController()) {
    const store = createSessionStore();
    store.getState().setMachines([{ ...STUDIO, pathStyle: "windows" }]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: WORKTREES });
    store.getState().setDraft("m-1", draft);
    render(
      <AppProvider value={{ store, controller }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );
    return { store, controller };
  }

  const clip = () => screen.getByLabelText("attach files") as HTMLButtonElement;

  /**
   * Dead, and **still focusable**, which is the point of `aria-disabled` over `disabled` here. A
   * `disabled` button leaves the tab order, taking the only explanation of why it is dead with it -
   * reachable by hovering a pointer and by nothing else.
   */
  it("is dead for a worktree the spawn has not cut yet, and says which way out there is", () => {
    withWorktrees({ path: PROJECT.path, vendor: "claude", model: "default", runIn: "worktree.new" });

    expect(clip().disabled).toBe(false);
    expect(clip().getAttribute("aria-disabled")).toBe("true");
    expect(clip().title).toMatch(/Pick an existing one under .run in. to attach/);
    const described = document.getElementById(clip().getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toMatch(/Pick an existing one under .run in. to attach/);
  });

  it("is live for one that exists, because that directory is on disk now", () => {
    withWorktrees({ path: PROJECT.path, vendor: "claude", model: "default", runIn: "worktree.existing:wt-side" });

    expect(clip().getAttribute("aria-disabled")).toBeNull();
    expect(clip().title).toBe("");
    expect(clip().getAttribute("aria-describedby")).toBeNull();
  });

  /**
   * The one way a file can be silently lost: attach it while a directory exists, then take the
   * directory away. The paperclip goes dead but the chip stays -- dropping it would throw away a
   * choice nobody asked to undo -- so the *send* has to be what stops, saying the paperclip's own
   * sentence. Sending anyway would deliver the message with the file quietly missing.
   */
  it("will not send while a held file has nowhere to land", async () => {
    const user = userEvent.setup();
    const writeFile = vi.fn(async () => {});
    const { store, controller } = withWorktrees(
      {
        path: PROJECT.path, vendor: "claude", model: "default",
        runIn: "worktree.existing:wt-side", text: "look at this",
      },
      stubController({ makeDir: vi.fn(async () => {}), writeFile } as unknown as Partial<Controller>),
    );

    await user.upload(
      document.querySelector("input[type=file]") as HTMLInputElement,
      new File(["hello"], "notes.txt", { type: "text/plain" }),
    );
    act(() => store.getState().setDraft("m-1", { runIn: "worktree.new" }));

    expect(screen.getByLabelText("attachments").textContent).toContain("notes.txt");
    expect(send().disabled).toBe(true);
    // The reason line under the card, found the way the field points at it. `getByText` would be
    // ambiguous: the paperclip carries the same sentence in its own `sr-only` description.
    const field = screen.getByLabelText("message");
    const line = (field.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(line).toMatch(/A new worktree does not exist until the chat starts/);

    await user.click(send());
    expect(controller.spawnTo).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  /**
   * The bytes go up inside the same `await` that spawns, and the **path** is what the message
   * carries - `session.input` is a bare string on the wire, so there is nowhere else to put it.
   * Written into the worktree the chat will actually run in, not into the project root.
   */
  it("writes the file into the run-in worktree and names it in the first message", async () => {
    const user = userEvent.setup();
    const writeFile = vi.fn(async () => {});
    const { controller } = withWorktrees(
      {
        path: PROJECT.path, vendor: "claude", model: "default",
        runIn: "worktree.existing:wt-side", text: "look at this",
      },
      stubController({ makeDir: vi.fn(async () => {}), writeFile } as unknown as Partial<Controller>),
    );

    await user.upload(
      document.querySelector("input[type=file]") as HTMLInputElement,
      new File(["hello"], "notes.txt", { type: "text/plain" }),
    );
    expect(screen.getByLabelText("attachments").textContent).toContain("notes.txt");

    await user.click(send());

    const written = writeFile.mock.calls.map((call) => (call as unknown as string[])[1]);
    expect(written.some((path) => path.endsWith("/.gitignore"))).toBe(true);
    const staged = written.find((path) => path.includes("notes")) as string;
    expect(staged.startsWith("C:/work/cadre-side/.cadre/attachments/")).toBe(true);

    const message = (controller.spawnTo as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[4] as string;
    expect(message.split("\n")[0]).toBe("look at this");
    // Windows spelling, because that is how the agent's own shell will read it back.
    expect(message.split("\n")[1]).toBe(staged.replaceAll("/", "\\"));
  });

  /**
   * A move is a teardown this pane knows about in advance, which is what makes it the one teardown
   * attachments survive. The text and the selections travel through the store and a `File` cannot,
   * so without the handoff the chips would vanish with the pane that held them - silently, since
   * nothing on the other side would show that anything had been attached.
   */
  it("carries held files to the pane it moves to", async () => {
    const user = userEvent.setup();
    const laptop: MachineInfo = {
      machineId: "m-2", name: "Laptop", online: true,
      capabilities: ["claude", "codex"], lastSeenAt: "2026-06-15T09:00:00.000Z",
    };
    const laptopNotes: ProjectInfo = { ...NOTES, projectId: "p-9", machineId: "m-2", path: "D:/laptop/notes" };
    const store = createSessionStore();
    store.getState().setMachines([{ ...STUDIO, pathStyle: "windows" }, laptop]);
    store.getState().applyEvent({ type: "project.list.result", projects: [NOTES, laptopNotes] });
    store.getState().setDraft("m-1", {
      path: NOTES.path, vendor: "claude", model: "default", text: "look at this",
    });
    const controller = stubController();
    const source = render(
      <AppProvider value={{ store, controller }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );

    await user.upload(
      document.querySelector("input[type=file]") as HTMLInputElement,
      new File(["hello"], "notes.txt", { type: "text/plain" }),
    );
    await choose(user, /folder/i, "D:/laptop/notes");
    source.unmount();

    render(
      <AppProvider value={{ store, controller }}>
        <DraftPanel machineId="m-2" />
      </AppProvider>,
    );
    expect(screen.getByLabelText("attachments").textContent).toContain("notes.txt");
  });

  /** A removed chip is a file that never goes up. */
  it("writes nothing for an attachment that was taken back off", async () => {
    const user = userEvent.setup();
    const writeFile = vi.fn(async () => {});
    withWorktrees(
      {
        path: PROJECT.path, vendor: "claude", model: "default",
        runIn: "worktree.existing:wt-side", text: "never mind",
      },
      stubController({ makeDir: vi.fn(async () => {}), writeFile } as unknown as Partial<Controller>),
    );

    await user.upload(
      document.querySelector("input[type=file]") as HTMLInputElement,
      new File(["hello"], "notes.txt", { type: "text/plain" }),
    );
    await user.click(screen.getByLabelText("remove notes.txt"));
    await user.click(send());

    expect(writeFile).not.toHaveBeenCalled();
  });
});

/**
 * The mint effect is a cold-start backstop: a pane opened for a machine with no draft mints one, or
 * it renders a permanently empty shell. It must not double as a resurrection.
 *
 * Closing an unfilled new chat discards the draft (`closeDraft`), and that discard publishes to a
 * still-mounted pane. Without the `held` guard the effect gets one last render, sees an absent draft
 * and no reason not to replace it, and puts an empty one straight back -- which is the whole of what
 * closing the tab was supposed to throw away.
 */
describe("the mint effect", () => {
  it("mints a draft for a machine that has none", () => {
    const { store } = setup();
    expect(store.getState().drafts["m-1"]).toEqual({ machineId: "m-1" });
  });

  it("does not put back a draft the close discarded", () => {
    const { store } = setup();
    expect(store.getState().drafts["m-1"]).toBeDefined();

    // What `AppShell` does on the editor input's `onWillDispose`, while the pane is still mounted.
    act(() => store.getState().closeDraft("m-1"));

    expect(store.getState().drafts["m-1"]).toBeUndefined();
  });
});

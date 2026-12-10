import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineInfo, ProjectInfo, SlashCommand } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { MAX_DRAFT_TEXT } from "../../store/drafts.js";
import { draftLocationKey } from "../../store/draftLocations.js";
import { createSessionStore } from "../../store/store.js";
import { getWorkspaceRoute, resetWorkspacePage } from "../workspacePages/route.js";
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
const locationKey = draftLocationKey({ contextId: "local" }, "m-1");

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
    // The model menu asks each machine's endpoint what it serves (`useEndpointModels`). Answering
    // nothing is the ordinary case — a machine on CLI login has no profile to report — and it is
    // what keeps these cases about drafts rather than about providers.
    readMachineProviders: vi.fn(async () => undefined),
    // The `/` menu asks the machine what it offers. CADRE's six is the honest stand-in for a daemon
    // with nothing of the user's on disk, and keeps these cases about drafts rather than commands.
    listCommands: vi.fn(async () => CADRE_SIX),
    // Prompt enhancement's read (#1001): switched off, the answer a machine that never opened the
    // page gives, so the composer's Enhance action stays out of these cases.
    readPromptEnhancement: vi.fn(async () => ({ settings: { enabled: false }, version: "v0", ready: false, blocked: "disabled" as const })),
    ...over,
  } as unknown as Controller;
}

const CADRE_SIX: SlashCommand[] = ["goal", "loop", "model", "diff", "review", "mcp"]
  .map((name) => ({ name, source: "cadre" as const }));

function setup(options: { projects?: ProjectInfo[]; controller?: Controller; machine?: MachineInfo } = {}) {
  const store = createSessionStore();
  store.getState().setMachines([options.machine ?? STUDIO]);
  store.getState().applyEvent({ type: "project.list.result", projects: options.projects ?? [PROJECT] });
  const controller = options.controller ?? stubController();
  render(
    <AppProvider value={{ store, controller }}>
      <DraftPanel machineId="m-1" />
    </AppProvider>,
  );
  return { store, controller };
}

async function choose(user: ReturnType<typeof userEvent.setup>, control: RegExp, option: string | RegExp) {
  if (control.test("folder")) {
    await user.click(projectPicker());
    const projects = within(await screen.findByRole("dialog", { name: "Choose project" }));
    const project = typeof option === "string" ? option.split("/").at(-1) : undefined;
    if (project !== undefined) await user.click(await projects.findByRole("button", { name: project }));
    await user.click(folderPicker());
    const folders = within(await screen.findByRole("dialog", { name: "Choose folder" }));
    await user.click(await folders.findByRole("button", { name: option }));
    return;
  }
  if (control.test("provider") || control.test("model")) {
    await user.click(screen.getByTestId("composer-model"));
    const picker = await screen.findByRole("dialog");
    const models = picker.querySelector<HTMLButtonElement>(".effort-panel button[data-effort-models]");
    if (models !== null) await user.click(models);
    if (control.test("provider")) {
      await user.click(within(picker).getByRole("button", { name: new RegExp(`^${String(option)}$`, "i") }));
      const choices = await within(picker).findAllByRole("option");
      await user.click(choices.find((row) => row.getAttribute("data-value") === "default") ?? choices[0]!);
      return;
    }
    const choices = await within(picker).findAllByRole("option");
    const row = option === "Default" ? choices.find((row) => row.getAttribute("data-value") === "default") : undefined;
    await user.click(row ?? await within(picker).findByRole("option", { name: option }));
    return;
  }
  await user.click(screen.getByRole("combobox", { name: control }));
  await user.click(await screen.findByRole("option", { name: option }));
}

const send = () => screen.getByLabelText("start chat") as HTMLButtonElement;
const message = () => screen.getByLabelText("message") as HTMLTextAreaElement;
const projectPicker = () => screen.getByTestId("draft-project-picker");
const folderPicker = () => screen.getByTestId("draft-folder-picker");

beforeEach(() => {
  localStorage.clear();
  resetWorkspacePage();
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { vi.unstubAllGlobals(); });

it("does not add a context switch or suffix when starting a native-1M model", async () => {
  const user = userEvent.setup();
  const { store, controller } = setup({ machine: { ...STUDIO, models: [
    { vendor: "claude", id: "claude-opus-5-5", label: "Opus 5.5", source: "vendor" },
    { vendor: "claude", id: "claude-opus-4-6", label: "Opus 4.6", source: "vendor" },
    { vendor: "claude", id: "claude-opus-4-6[1m]", label: "Opus 4.6 (1M)", source: "vendor" },
  ] } });
  act(() => store.getState().setLongContext(true));
  await choose(user, /provider/i, "claude");
  await choose(user, /model/i, "Opus 5.5");
  expect(screen.queryByLabelText("1M context")).toBeNull();
  await user.type(message(), "continue");
  await user.click(send());
  expect(controller.spawnTo).toHaveBeenCalledWith(
    { kind: "project", projectId: "p-1" },
    "claude", { model: "claude-opus-5-5" }, "m-1", { text: "continue" },
    undefined, { key: locationKey, location: { projectKey: PROJECT.projectId, path: PROJECT.path } },
  );
});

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
    expect(folderPicker().textContent).toContain(PROJECT.path);
    expect(send().disabled).toBe(true);
    // The folder is no longer what is missing, so the reason names the next thing that is.
    expect(screen.queryByText("Choose a folder to work in.")).toBeNull();
  });

  it("leaves the draft pointing nowhere when the machine has no folder to offer", () => {
    const { store } = setup({ projects: [] });

    expect(store.getState().drafts["m-1"]).toEqual({ machineId: "m-1" });
    expect(screen.getByText("Choose a project to work in.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Choose project" })).toBe(projectPicker());
    expect(screen.queryByTestId("draft-folder-picker")).toBeNull();
  });

  /*
    The remembered folder wins over "the first one in the list", which is the entire point: the list
    is ordered by what the machine holds, and the reader's own last choice is the better guess.
  */
  it("opens in the folder this machine's chats were last pointed at", () => {
    const store = createSessionStore();
    store.getState().setMachines([STUDIO]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT, NOTES] });
    store.getState().rememberChatLocation(locationKey, { projectKey: NOTES.projectId, path: NOTES.path });
    store.getState().setDraft("m-1", { projectKey: PROJECT.projectId, path: PROJECT.path });
    store.getState().discardDraft("m-1");

    render(
      <AppProvider value={{ store, controller: stubController() }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );

    expect(folderPicker().textContent).toContain(NOTES.path);
    expect(projectPicker().textContent).toContain(NOTES.name);
  });

  it("clears the current location without forgetting the next draft's default", async () => {
    const user = userEvent.setup();
    const { store } = setup({ projects: [PROJECT, NOTES] });
    act(() => store.getState().rememberChatLocation(locationKey, { projectKey: NOTES.projectId, path: NOTES.path }));
    await user.type(message(), "keep me");

    await user.click(screen.getByRole("button", { name: "Clear folder" }));
    expect(folderPicker().textContent).toBe("Choose folder");
    expect(projectPicker().textContent).toBe(NOTES.name);
    await user.click(screen.getByRole("button", { name: "Clear project" }));
    expect(projectPicker().textContent).toBe("Choose project");
    expect(screen.queryByTestId("draft-folder-picker")).toBeNull();
    expect(message().value).toBe("keep me");

    act(() => store.getState().discardDraft("m-1"));
    expect(projectPicker().textContent).toBe(NOTES.name);
    expect(folderPicker().textContent).toBe(NOTES.path);
  });

  it("does not use a legacy folder choice that may have come from an unsent draft", () => {
    const original = localStorage.getItem("cadre.settings");
    try {
      localStorage.setItem("cadre.settings", JSON.stringify({ lastFolders: { "m-1": NOTES.path } }));
      setup({ projects: [PROJECT, NOTES] });
      expect(folderPicker().textContent).toContain(PROJECT.path);
    } finally {
      if (original === null) localStorage.removeItem("cadre.settings");
      else localStorage.setItem("cadre.settings", original);
    }
  });

  /** A folder the machine no longer registers cannot be resolved, so it must not be applied. */
  it("falls back to the folder list when the remembered folder is gone", () => {
    const store = createSessionStore();
    store.getState().setMachines([STUDIO]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
    store.getState().rememberChatLocation(locationKey, { projectKey: NOTES.projectId, path: "C:/work/unregistered-since" });

    render(
      <AppProvider value={{ store, controller: stubController() }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );

    expect(folderPicker().textContent).toContain(PROJECT.path);
  });

  /**
   * The three-step walk. Each assertion is the *previous* control having been accepted, which is what
   * makes this one test rather than three that could each pass on a permanently dead button.
   *
   * **Model is not one of the steps any more**, and that is the reported defect fixed: choosing a
   * provider lands the picker on `default` rather than on nothing, so "Choose a model." is skipped
   * straight to the message. See {@link resolveModel}.
   */
  it("stays disabled until folder, provider and text all exist", async () => {
    const user = userEvent.setup();
    setup();

    await choose(user, /folder/i, "C:/work/cadre");
    expect(send().disabled).toBe(true);
    expect(screen.getByText("Choose a provider.")).toBeDefined();

    await choose(user, /provider/i, "claude");
    expect(send().disabled).toBe(true);
    // The model control resolved itself, so the reason line has moved past it.
    expect(screen.queryByText("Choose a model.")).toBeNull();
    expect(screen.getByLabelText(/model/i).textContent).toContain("Default");
    expect(screen.getByText("Write a message to start the chat.")).toBeDefined();

    await user.type(message(), "port the shell subsystem");
    expect(send().disabled).toBe(false);
    // Nothing left to explain, so nothing is said. A "ready" note would be the absence of a note.
    // Asserted against `aria-describedby` rather than against the text: the empty body above says
    // "Choose a folder, a provider and a model…" for the whole life of the pane, so a text query
    // would match that sentence and pass on a reason line that was still there.
    expect(message().getAttribute("aria-describedby")).toBeNull();
  });

  it("switches from project to folder without offering branch creation", async () => {
    const user = userEvent.setup();
    setup({ projects: [PROJECT, NOTES] });

    await choose(user, /folder/i, "C:/work/notes");
    expect(screen.queryByLabelText(/run in/i)).toBeNull();

    await choose(user, /folder/i, "C:/work/cadre");
    expect(screen.queryByLabelText(/run in/i)).toBeNull();
    expect(screen.queryByText(/new branch from/i)).toBeNull();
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
      { kind: "project", projectId: "p-1" },
      "claude",
      {},
      "m-1",
      // A `FirstMessage` rather than a bare string, and with **no** origin: this is the human draft
      // composer, so there is no plugin to name. The shape is what gives a plugin-started chat
      // somewhere to put its attribution, which is why the field is asserted rather than the
      // argument count (#1110).
      { text: "port the shell subsystem" },
      undefined, { key: locationKey, location: { projectKey: PROJECT.projectId, path: PROJECT.path } },
    );
  });

  /**
   * The approval mode the card chose reaches the spawn, in the wire's vocabulary.
   *
   * The pair with `delivers the typed text` above, which asserts the `{}` this one has to be
   * different from: a spawn that says nothing about approvals is the spawn every surface sent
   * before this control existed, and one that says `bypass` is a session that will run tools
   * without asking. Those two must not be the same message.
   */
  it("carries a chosen approval mode into the spawn", async () => {
    const user = userEvent.setup();
    const { controller } = setup();

    await choose(user, /folder/i, "C:/work/cadre");
    await choose(user, /provider/i, "claude");
    await choose(user, /model/i, "Default");
    await user.click(screen.getByTestId("composer-permission-mode"));
    await user.click(await screen.findByRole("option", { name: "Full access" }));
    await user.type(message(), "just do it");
    await user.click(send());

    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "project", projectId: "p-1" },
      "claude",
      { permissionMode: "bypass" },
      "m-1",
      { text: "just do it" },
      undefined, { key: locationKey, location: { projectKey: PROJECT.projectId, path: PROJECT.path } },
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
      expect.anything(), "claude", {}, "m-1", { text: "first\nsecond" },
      undefined, { key: locationKey, location: { projectKey: PROJECT.projectId, path: PROJECT.path } },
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
   * **There is no discard button**, and closing the tab is what replaced it.
   *
   * It sat under the composer and was the only way to be rid of a draft that had picked a folder,
   * because such a draft used to outlive its tab. Both halves went together: closing now discards
   * whatever the draft holds (`closeDraft`), which is what the reader already expects of an unsent
   * chat, and leaves nothing for a button to do. Asserted by absence *and* by the replacement
   * working, so deleting the label alone could not make this pass.
   */
  it("offers no discard button, because closing the tab is the discard", async () => {
    const user = userEvent.setup();
    const { store } = setup();
    await user.type(message(), "never mind");
    await choose(user, /folder/i, "C:/work/cadre");

    expect(screen.queryByLabelText("discard this draft")).toBeNull();

    // What `AppShell` does on the editor input's `onWillDispose`.
    act(() => store.getState().closeDraft("m-1"));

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
 * **A long paste, kept whole and accounted for** (#438).
 *
 * The field is a controlled textarea over store state, so the store's cap *was* the composer's cap:
 * pasting a 20 KB spec re-rendered the field holding 8 192 characters and `send` delivered that
 * short string, with nothing on screen mentioning a limit. The live-session composer had no such
 * cap, so the same paste worked one pane over -- which made the loss read as a glitch.
 *
 * The store no longer cuts. What remains is a bound on the *settings document*, which is rewritten
 * whole on every write, and the note below is the whole of what makes it not silent.
 */
describe("a paste longer than the persist cap", () => {
  const OVERSIZE = `paste\n${"x".repeat(MAX_DRAFT_TEXT)}`;

  /**
   * A chat whose controls are already answered, with the paste as the last act.
   *
   * Seeded rather than clicked, for the reason `seedDraft` gives in the scenario registry: the
   * subject here is the text, and the folder a returning draft already holds is the ordinary case.
   * (Clicking would not have worked anyway -- with one folder on offer the control's value is
   * already that folder, and Radix fires no change for a selection that is not one.)
   */
  async function pasteOversize(text = OVERSIZE) {
    const user = userEvent.setup();
    const seeded = setup();
    act(() => {
      seeded.store.getState().setDraft("m-1", { path: PROJECT.path, vendor: "claude", model: "default" });
    });
    await user.click(message());
    await user.paste(text);
    return { ...seeded, user };
  }

  it("leaves every character in the field", async () => {
    const { store } = await pasteOversize();

    expect(message().value).toBe(OVERSIZE);
    expect(store.getState().drafts["m-1"]?.text).toBe(OVERSIZE);
  });

  /** The whole point: the session's first message is what was pasted, not a prefix of it. */
  it("sends the whole thing", async () => {
    const { controller, user } = await pasteOversize();
    await user.click(send());

    const sent = (controller.spawnTo as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[4] as { text: string };
    expect(sent.text).toBe(OVERSIZE);
  });

  /**
   * And it says so. Wired into `aria-describedby` as well as drawn, because a reader who cannot see
   * the line is exactly the one the silence hurt most.
   */
  it("says what will not survive a restart, without blocking the send", async () => {
    await pasteOversize();

    const note = screen.getByText(new RegExp(String(MAX_DRAFT_TEXT)));
    expect(note.textContent).toContain(String(MAX_DRAFT_TEXT));
    expect(message().getAttribute("aria-describedby")).toContain(note.id);
    expect(send().disabled).toBe(false);
  });

  /** Nothing to say for a message that fits, which is every message anybody actually types. */
  it("says nothing about a message that fits", async () => {
    await pasteOversize("x".repeat(MAX_DRAFT_TEXT));

    expect(screen.queryByText(new RegExp(String(MAX_DRAFT_TEXT)))).toBeNull();
    expect(message().getAttribute("aria-describedby")).toBeNull();
  });

  /**
   * A draft with no folder is not written down at all, so promising that a prefix of it comes back
   * would be a worse lie than saying nothing. The reason line already names the folder as the thing
   * to fix.
   */
  it("says nothing while the draft has no folder to be written down under", async () => {
    const user = userEvent.setup();
    setup({ projects: [] });
    await user.click(message());
    await user.paste(OVERSIZE);

    expect(screen.queryByText(new RegExp(String(MAX_DRAFT_TEXT)))).toBeNull();
  });
});

/**
 * A folder on another machine, which the menu no longer offers.
 *
 * Folding the machine choice into the folder choice once meant the menu listed every machine, and
 * picking a folder elsewhere *moved the whole draft* -- writing, provider and model travelling, `run
 * in` dropped, a confirm dialog in front of the case where the target already held writing. That was
 * a machine control wearing a folder control's clothes, and it was reachable in one click from both
 * the menu and the quick-start chips. A chat now starts on the machine it was started under, so the
 * menu is this machine's folders and nothing else.
 */
describe("a folder on another machine", () => {
  const LAPTOP: MachineInfo = {
    machineId: "m-2", name: "Laptop", online: true,
    capabilities: ["claude", "codex"], lastSeenAt: "2026-06-15T09:00:00.000Z",
  };

  /** Same shape as {@link NOTES}, on the other machine. Its path is unique, so the query stays exact. */
  const LAPTOP_NOTES: ProjectInfo = { ...NOTES, projectId: "p-3", machineId: "m-2", path: "D:/laptop/notes" };

  it("lists neither the machine nor its folders", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([STUDIO, LAPTOP]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT, LAPTOP_NOTES] });
    store.getState().setDraft("m-1", { path: PROJECT.path, text: "carry me over" });
    render(
      <AppProvider value={{ store, controller: stubController() }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );

    await user.click(projectPicker());
    const projects = within(await screen.findByRole("dialog", { name: "Choose project" }));
    expect(projects.queryByRole("button", { name: "C:/work/cadre" })).toBeNull();
    await user.click(projects.getByRole("button", { name: "cadre" }));
    await user.click(folderPicker());

    const folders = within(await screen.findByRole("dialog", { name: "Choose folder" }));
    expect(await folders.findByRole("button", { name: "C:/work/cadre" })).toBeDefined();
    expect(folders.queryByRole("button", { name: "D:/laptop/notes" })).toBeNull();
    // The heading too: a machine named in this menu is a machine the reader can send work to.
    expect(screen.queryByText("Laptop")).toBeNull();
    // And nothing was moved anywhere by the roster merely holding a second machine.
    expect(store.getState().drafts["m-2"]).toBeUndefined();
  });
});

it("offers Add project and opens the Folder menu for the new project", async () => {
  const user = userEvent.setup();
  const { store } = setup();
  await user.type(message(), "keep the draft");
  await user.click(projectPicker());
  await user.click(screen.getByRole("button", { name: "Add project" }));
  const route = getWorkspaceRoute();
  expect(route?.page).toBe("newProject");
  if (route?.page !== "newProject") return;
  expect(route.fromDraft?.machineId).toBe("m-1");
  act(() => {
    store.getState().applyEvent({ type: "project.lifecycle", change: "added", project: NOTES });
    resetWorkspacePage();
    route.fromDraft?.onCreated(NOTES.projectId);
  });
  expect(message().value).toBe("keep the draft");
  expect(projectPicker().textContent).toBe(NOTES.name);
  expect(screen.getByRole("dialog", { name: "Choose folder" })).toBeDefined();
  expect(screen.getByRole("button", { name: NOTES.path })).toBeDefined();
  expect(screen.queryByRole("button", { name: PROJECT.path })).toBeNull();
  expect(screen.getByRole("button", { name: "Add folder…" })).toBeDefined();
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

    await user.click(screen.getByLabelText("use C:/work/notes"));

    expect(store.getState().drafts["m-1"]?.path).toBe("C:/work/notes");
  });

  /** A chip that changes nothing reads as broken, so the folder already chosen is not offered. */
  it("drops the chip for the folder that is already chosen", async () => {
    const user = userEvent.setup();
    const { store } = withSessions();

    await user.click(screen.getByLabelText("use C:/work/notes"));

    expect(store.getState().drafts["m-1"]?.path).toBe("C:/work/notes");
    expect(screen.queryByLabelText("use C:/work/notes")).toBeNull();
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
  it("can attach in a git project without waiting for a new worktree", () => {
    withWorktrees({ path: PROJECT.path, vendor: "claude", model: "default", runIn: "worktree.new" });

    expect(clip().disabled).toBe(false);
    expect(clip().getAttribute("aria-disabled")).toBeNull();
  });

  it("is live for one that exists, because that directory is on disk now", () => {
    withWorktrees({ path: PROJECT.path, vendor: "claude", model: "default", runIn: "worktree.existing:wt-side" });

    expect(clip().getAttribute("aria-disabled")).toBeNull();
    expect(clip().closest("[data-tooltip-anchor]")?.getAttribute("data-tooltip-label")).toBe("attach files");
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
        projectKey: PROJECT.projectId, path: PROJECT.path, vendor: "claude", model: "default",
        runIn: "worktree.existing:wt-side", text: "look at this",
      },
      stubController({ makeDir: vi.fn(async () => {}), writeFile } as unknown as Partial<Controller>),
    );

    await user.upload(
      document.querySelector("input[type=file]") as HTMLInputElement,
      new File(["hello"], "notes.txt", { type: "text/plain" }),
    );
    act(() => store.getState().setDraft("m-1", { path: "C:/removed" }));

    expect(screen.getByLabelText("attachments").textContent).toContain("notes.txt");
    expect(send().disabled).toBe(true);
    // The reason line under the card, found the way the field points at it. `getByText` would be
    // ambiguous: the paperclip carries the same sentence in its own `sr-only` description.
    const field = screen.getByLabelText("message");
    const line = (field.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(line).toMatch(/folder/i);

    await user.click(send());
    expect(controller.spawnTo).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  /**
   * The bytes go up inside the same `await` that spawns, and the **path** is what the message
   * carries - `session.input` is a bare string on the wire, so there is nowhere else to put it.
   * Written into the worktree the chat will actually run in, not into the project root.
   */
  it("writes the file into the selected folder and names it in the first message", async () => {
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
    expect(staged.startsWith("C:/work/cadre/.cadre/attachments/")).toBe(true);

    const message = (controller.spawnTo as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[4] as { text: string };
    expect(message.text.split("\n")[0]).toBe("look at this");
    // Windows spelling, because that is how the agent's own shell will read it back.
    expect(message.text.split("\n")[1]).toBe(staged.replaceAll("/", "\\"));
  });

  /**
   * Attachments do not outlive their pane, and there is no longer any teardown that spares them.
   *
   * One used to: a draft moving to another machine handed its held files to the pane opening there,
   * because the text and the selections travelled through the store and a `File` cannot. Moving is
   * gone, so the hand-off is gone with it -- and this is the assertion that the files really are
   * dropped rather than parked somewhere a later pane could surprise somebody with.
   */
  it("drops held files when the pane goes, rather than parking them", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([{ ...STUDIO, pathStyle: "windows" }]);
    store.getState().applyEvent({ type: "project.list.result", projects: [NOTES] });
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
    expect(screen.getByLabelText("attachments").textContent).toContain("notes.txt");
    source.unmount();

    render(
      <AppProvider value={{ store, controller }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );
    expect(screen.queryByLabelText("attachments")).toBeNull();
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

/**
 * The `/` menu in a draft (slash-menu spec §4). A draft has no session, so the menu asks the machine
 * what it offers, and a command typed here either changes the draft, rides the spawn as an intent, or
 * is refused with a reason — and never travels to the agent as text.
 */
describe("the / menu in a draft", () => {
  /** A draft with folder, provider and model chosen: the state every case below starts from. */
  async function ready(over: Partial<Controller> = {}) {
    const user = userEvent.setup();
    const { store, controller } = setup({ controller: stubController(over) });
    await choose(user, /folder/i, "C:/work/cadre");
    await choose(user, /provider/i, "claude");
    await choose(user, /model/i, "Default");
    return { user, store, controller };
  }

  it("opens on / with what the machine offers, vendor rows after CADRE's", async () => {
    const listCommands = vi.fn(async () => [
      ...CADRE_SIX,
      { name: "compact", source: "vendor" as const, description: "Free up context" },
    ]);
    const { user } = await ready({ listCommands });
    await user.click(message());
    await user.type(message(), "/");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(7));
    expect(listCommands).toHaveBeenCalledWith("m-1", "claude", "C:/work/cadre");
    const rows = screen.getAllByRole("option").map((row) => row.textContent ?? "");
    expect(rows[0]).toContain("/goal");
    expect(rows[6]).toContain("/compact");
  });

  it("offers CADRE's own commands when the machine does not answer", async () => {
    const { user } = await ready({ listCommands: vi.fn(async () => { throw new Error("timeout"); }) });
    await user.click(message());
    await user.type(message(), "/");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(12));
  });

  /** The three surfaces need a session that exists; in a draft the row says so before Enter does. */
  it("greys /diff, /review and /mcp, and refuses them on send", async () => {
    const { user, controller } = await ready();
    await user.click(message());
    await user.type(message(), "/diff");
    const row = await screen.findByRole("option");
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(row.textContent).toContain("/diff is not available here.");
    // Dismiss the menu so Enter reaches the send, which is the reader insisting.
    await user.keyboard("{Escape}");
    await user.keyboard("{Enter}");
    expect(await screen.findByText("/diff is not available here.")).toBeDefined();
    expect(controller.spawnTo).not.toHaveBeenCalled();
  });

  it("/model <id> sets the draft's model and spawns nothing", async () => {
    const { user, store, controller } = await ready();
    await user.click(message());
    await user.type(message(), "/model claude-sonnet-5{Enter}");
    await waitFor(() => expect(store.getState().drafts["m-1"]?.model).toBe("claude-sonnet-5"));
    expect(controller.spawnTo).not.toHaveBeenCalled();
    expect(message().value).toBe("");
  });

  /**
   * The completion path, with a model the machine advertises: the first Enter completes the id from
   * the argument stage, the second sends. The case above types an id the roster does not hold and so
   * covers the free-text path; this one covers the row.
   */
  it("/model completes an advertised id from the menu, then sets it on send", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([{
      ...STUDIO,
      models: [
        { vendor: "claude", id: "default", label: "Default", source: "vendor" },
        { vendor: "claude", id: "claude-sonnet-5", label: "Sonnet 5", source: "vendor" },
      ],
    }]);
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
    store.getState().setDraft("m-1", { path: PROJECT.path, vendor: "claude", model: "default" });
    const controller = stubController();
    render(
      <AppProvider value={{ store, controller }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );

    await user.click(message());
    await user.type(message(), "/model son");
    await waitFor(() => expect(screen.getByRole("option").textContent).toContain("claude-sonnet-5"));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(message().value).toBe("/model claude-sonnet-5 "));
    expect(controller.spawnTo).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(store.getState().drafts["m-1"]?.model).toBe("claude-sonnet-5"));
    expect(controller.spawnTo).not.toHaveBeenCalled();
    // And the control now shows what the line set, so the two agree.
    expect(screen.getByLabelText(/model/i).textContent).toContain("Sonnet 5");
  });

  /**
   * A command spawns with no message, and attached files are named in the message — so a command
   * beside attachments is refused before anything is uploaded, with the files kept. Raised by an
   * independent review, which found the upload happening and the paths going nowhere.
   */
  it("refuses a command while files are attached, and uploads nothing", async () => {
    const user = userEvent.setup();
    const writeFile = vi.fn(async () => {});
    const store = createSessionStore();
    store.getState().setMachines([{ ...STUDIO, pathStyle: "windows" }]);
    store.getState().applyEvent({ type: "project.list.result", projects: [NOTES] });
    store.getState().setDraft("m-1", { path: NOTES.path, vendor: "claude", model: "default" });
    const controller = stubController({ makeDir: vi.fn(async () => {}), writeFile } as unknown as Partial<Controller>);
    render(
      <AppProvider value={{ store, controller }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );

    await user.upload(
      document.querySelector("input[type=file]") as HTMLInputElement,
      new File(["hello"], "notes.txt", { type: "text/plain" }),
    );
    expect(screen.getByLabelText("attachments").textContent).toContain("notes.txt");
    await user.click(message());
    await user.type(message(), "/goal ship it{Enter}");

    expect(await screen.findByText(/Attached files travel with a message/)).toBeDefined();
    expect(controller.spawnTo).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(screen.getByLabelText("attachments").textContent).toContain("notes.txt");
    expect(message().value).toBe("/goal ship it");
  });

  it("/goal spawns with no first message and the objective as the intent", async () => {
    const { user, controller } = await ready();
    await user.click(message());
    await user.type(message(), "/goal ship it{Enter}");
    await waitFor(() => expect(controller.spawnTo).toHaveBeenCalled());
    const call = (controller.spawnTo as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(call[1]).toBe("claude");
    expect(call[4]).toBeUndefined();
    expect(call[5]).toEqual({ kind: "goal", objective: "ship it" });
  });

  it("a bare /goal is told what it is missing, and spawns nothing", async () => {
    const { user, controller } = await ready();
    await user.click(message());
    await user.type(message(), "/goal");
    await user.keyboard("{Escape}{Enter}");
    expect(await screen.findByText("/goal needs something after it.")).toBeDefined();
    expect(controller.spawnTo).not.toHaveBeenCalled();
  });

  it("refuses compaction before a live session exists, even when the vendor advertises it", async () => {
    const listCommands = vi.fn(async () => [...CADRE_SIX, { name: "compact", source: "vendor" as const }]);
    const { user, controller } = await ready({ listCommands });
    await user.click(message());
    await user.type(message(), "/compact");
    await user.keyboard("{Escape}{Enter}");
    expect(await screen.findByText("/compact is not available here.")).toBeDefined();
    expect(controller.spawnTo).not.toHaveBeenCalled();
  });

  /** A vendor's command is text to CADRE: it goes where the first message goes. */
  it("a vendor command travels as the first message", async () => {
    const listCommands = vi.fn(async () => [...CADRE_SIX, { name: "cost", source: "vendor" as const }]);
    const { user, controller } = await ready({ listCommands });
    await user.click(message());
    await user.type(message(), "/cost");
    await user.keyboard("{Escape}{Enter}");
    await waitFor(() => expect(controller.spawnTo).toHaveBeenCalled());
    expect((controller.spawnTo as ReturnType<typeof vi.fn>).mock.calls[0]![4]).toEqual({ text: "/cost" });
  });
});

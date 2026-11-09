import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineInfo, ProjectInfo, PromptEnhanceResultMsg } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import type { PromptEnhancementSnapshot } from "../store/context.js";
import { createSessionStore } from "../store/store.js";
import { DraftPanel } from "./draft/DraftPanel.js";
import { tooltipLabel } from "../test-support/tooltipLabel.js";

/**
 * The composer's **Enhance prompt** action (#1001), driven through the new-chat composer -- the one
 * whose draft lives in the store, so every claim about "the draft" can be read back from it.
 *
 * The claims: the action exists only where the machine has it switched on and the reader may run
 * agents; the answer **replaces the draft for review** and is never sent; one click restores the
 * original; Cancel leaves the draft alone; errors are said, not swallowed.
 */

const STUDIO: MachineInfo = {
  machineId: "m-1", name: "Studio", online: true,
  capabilities: ["claude", "codex"], lastSeenAt: "2026-09-27T09:00:00.000Z",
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

const READY: PromptEnhancementSnapshot = {
  settings: { enabled: true, vendor: "claude", model: "claude-sonnet-5" },
  version: "v1",
  ready: true,
};
const OFF: PromptEnhancementSnapshot = { settings: { enabled: false }, version: "v0", ready: false, blocked: "disabled" };

function result(partial: Partial<PromptEnhanceResultMsg>): PromptEnhanceResultMsg {
  return { type: "prompt.enhance.result", machineId: "m-1", requestId: "r", outcome: "ok", ...partial };
}

function stubController(over: Partial<Controller> = {}): Controller {
  return {
    spawnTo: vi.fn(),
    readMachineProviders: vi.fn(async () => undefined),
    listCommands: vi.fn(async () => []),
    readPromptEnhancement: vi.fn(async () => READY),
    enhancePrompt: vi.fn(async () => result({ text: "Rewritten." })),
    ...over,
  } as unknown as Controller;
}

function setup(options: { controller?: Controller; snapshot?: PromptEnhancementSnapshot; permission?: "read" | "write" } = {}) {
  const store = createSessionStore();
  store.getState().setMachines([STUDIO]);
  store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
  if (options.permission !== undefined) store.getState().setMachineAccess([{ machineId: "m-1", permission: options.permission }]);
  const controller = options.controller ?? stubController({
    // What the daemon answers, filed on the row the way the controller files it.
    readPromptEnhancement: vi.fn(async () => {
      const snapshot = options.snapshot ?? READY;
      store.getState().setMachinePromptEnhancement("m-1", snapshot);
      return snapshot;
    }),
  });
  render(
    <AppProvider value={{ store, controller }}>
      <DraftPanel machineId="m-1" />
    </AppProvider>,
  );
  const draft = () => store.getState().drafts["m-1"]?.text ?? "";
  return { store, controller, draft };
}

const message = () => screen.getByLabelText("message") as HTMLTextAreaElement;
const enhanceButton = () => screen.queryByRole("button", { name: "enhance prompt" });

beforeEach(() => localStorage.clear());

describe("where the Enhance action appears", () => {
  it("is offered once the machine says it is ready", async () => {
    setup();
    expect(await screen.findByRole("button", { name: "enhance prompt" })).toBeTruthy();
  });

  it("is not offered where it is switched off", async () => {
    const { controller } = setup({ snapshot: OFF });
    await waitFor(() => expect(controller.readPromptEnhancement).toHaveBeenCalledWith("m-1"));
    expect(enhanceButton()).toBeNull();
  });

  it("is not offered to a reader who may only look at the machine", async () => {
    const { controller } = setup({ permission: "read" });
    await waitFor(() => expect(controller.readPromptEnhancement).toHaveBeenCalled());
    expect(enhanceButton()).toBeNull();
  });

  it("is dead on an empty draft", async () => {
    setup();
    const button = (await screen.findByRole("button", { name: "enhance prompt" })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});

describe("what an enhancement does to the draft", () => {
  it("replaces the draft for review, sends nothing, and one click restores the original", async () => {
    const user = userEvent.setup();
    const controller = stubController();
    const { store, draft } = setup({ controller });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    await user.type(message(), "fix the upload retry");
    await user.click(await screen.findByRole("button", { name: "enhance prompt" }));

    await waitFor(() => expect(draft()).toBe("Rewritten."));
    expect(message().value).toBe("Rewritten.");
    expect(controller.enhancePrompt).toHaveBeenCalledWith(
      "m-1",
      "fix the upload retry",
      expect.objectContaining({ context: "Claude chat in C:/work/cadre" }),
    );
    // Review, not send: no spawn happened.
    expect(controller.spawnTo).not.toHaveBeenCalled();
    expect(screen.getByText("Enhanced — review it, then send.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "restore the original draft" }));
    expect(draft()).toBe("fix the upload retry");
    expect(screen.queryByRole("button", { name: "restore the original draft" })).toBeNull();
  });

  it("cancels on a second click and leaves the draft as it was", async () => {
    const user = userEvent.setup();
    let aborted = false;
    const controller = stubController({
      enhancePrompt: vi.fn(
        (_m: string, _d: string, options?: { signal?: AbortSignal }) =>
          new Promise<PromptEnhanceResultMsg>((resolve) => {
            options?.signal?.addEventListener("abort", () => {
              aborted = true;
              resolve(result({ outcome: "cancelled" }));
            });
          }),
      ) as unknown as Controller["enhancePrompt"],
    });
    const { store, draft } = setup({ controller });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    await user.type(message(), "keep me");
    await user.click(await screen.findByRole("button", { name: "enhance prompt" }));

    const cancel = await screen.findByRole("button", { name: "cancel enhancement" });
    expect(cancel.getAttribute("aria-busy")).toBe("true");
    await user.click(cancel);
    await waitFor(() => expect(aborted).toBe(true));
    await screen.findByRole("button", { name: "enhance prompt" });
    expect(draft()).toBe("keep me");
    expect(screen.queryByRole("button", { name: "restore the original draft" })).toBeNull();
  });

  it("answers the shortcut, in this composer", async () => {
    const user = userEvent.setup();
    const controller = stubController();
    const { store, draft } = setup({ controller });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    await user.type(message(), "shortcut draft");
    await screen.findByRole("button", { name: "enhance prompt" });
    fireEvent.keyDown(message(), { key: "E", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(draft()).toBe("Rewritten."));
  });

  it("answers the default with either modifier, as it always has", async () => {
    const user = userEvent.setup();
    const controller = stubController();
    const { store, draft } = setup({ controller });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    await user.type(message(), "shortcut draft");
    await screen.findByRole("button", { name: "enhance prompt" });
    fireEvent.keyDown(message(), { key: "E", metaKey: true, shiftKey: true });
    await waitFor(() => expect(draft()).toBe("Rewritten."));
  });

  /** #998: the shortcut is a keybinding, so Settings › Keybindings can move it. */
  it("answers a rebound shortcut, and the old chord no longer", async () => {
    const user = userEvent.setup();
    const controller = stubController();
    const { store, draft } = setup({ controller });
    store.getState().setKeybindings({ ...store.getState().keybindings, enhancePrompt: "Alt+Shift+R" });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    await user.type(message(), "shortcut draft");
    const button = await screen.findByRole("button", { name: "enhance prompt" });
    // The tooltip and the accessible shortcut follow the binding.
    expect(tooltipLabel(button)).toContain("Alt+Shift+R");
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Alt+Shift+R");

    fireEvent.keyDown(message(), { key: "E", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(message(), { key: "E", metaKey: true, shiftKey: true });
    expect(controller.enhancePrompt).not.toHaveBeenCalled();

    fireEvent.keyDown(message(), { key: "R", altKey: true, shiftKey: true });
    await waitFor(() => expect(draft()).toBe("Rewritten."));
  });

  /**
   * A binding the composer's own field also answers -- Ctrl+Enter reaches the field's "Enter sends"
   * -- must enhance and nothing else: a draft sent at the moment its rewrite was asked for is the one
   * outcome the action promises never to cause. Found by an independent review.
   */
  it("claims a rebound shortcut the field would otherwise send on", async () => {
    const user = userEvent.setup();
    const controller = stubController();
    const { store, draft } = setup({ controller });
    store.getState().setKeybindings({ ...store.getState().keybindings, enhancePrompt: "Ctrl+Enter" });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    await user.type(message(), "shortcut draft");
    await screen.findByRole("button", { name: "enhance prompt" });
    // React answers the field's `onKeyDown` from a listener at its root, above the composer card, so
    // a keystroke that reaches the document reached the field's send handler too.
    const heard = vi.fn();
    document.addEventListener("keydown", heard);
    try {
      fireEvent.keyDown(message(), { key: "Enter", ctrlKey: true });
    } finally {
      document.removeEventListener("keydown", heard);
    }
    expect(heard).not.toHaveBeenCalled();
    await waitFor(() => expect(draft()).toBe("Rewritten."));
    expect(controller.spawnTo).not.toHaveBeenCalled();
  });

  it("says why an enhancement failed and leaves the draft alone", async () => {
    const user = userEvent.setup();
    const controller = stubController({
      enhancePrompt: vi.fn(async () =>
        result({
          outcome: "error",
          vendor: "claude",
          error: { code: "not-signed-in", message: "Not logged in · Please run /login" },
        }),
      ),
    });
    const { store, draft } = setup({ controller });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    await user.type(message(), "unchanged");
    await user.click(await screen.findByRole("button", { name: "enhance prompt" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Claude is not signed in on this machine: Not logged in · Please run /login");
    expect(draft()).toBe("unchanged");
  });

  it("warns when only the beginning of a long draft was enhanced", async () => {
    const user = userEvent.setup();
    const controller = stubController({ enhancePrompt: vi.fn(async () => result({ text: "Short.", truncated: true })) });
    const { store } = setup({ controller });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    await user.type(message(), "long");
    await user.click(await screen.findByRole("button", { name: "enhance prompt" }));
    expect(await screen.findByText(/Only the first 20000 characters were enhanced/)).toBeTruthy();
  });

  it("says so when the machine never answered", async () => {
    const user = userEvent.setup();
    const controller = stubController({ enhancePrompt: vi.fn(async () => { throw new Error("prompt.enhance timeout"); }) });
    const { store } = setup({ controller });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    await user.type(message(), "x");
    await act(async () => {
      await user.click(await screen.findByRole("button", { name: "enhance prompt" }));
    });
    expect((await screen.findByRole("alert")).textContent).toBe("The enhancement could not reach this machine: prompt.enhance timeout");
  });
});

describe("review findings (#1001): never over newer words, never an orphaned Cancel, never a stolen caret", () => {
  /** A controlled `enhancePrompt`: resolves only when the test says so. */
  function deferred() {
    let finish: (result: PromptEnhanceResultMsg) => void = () => {};
    const enhancePrompt = vi.fn(
      (_m: string, _d: string, options?: { signal?: AbortSignal }) =>
        new Promise<PromptEnhanceResultMsg>((resolve) => {
          finish = resolve;
          options?.signal?.addEventListener("abort", () => resolve(result({ outcome: "cancelled" })));
        }),
    );
    return { enhancePrompt: enhancePrompt as unknown as Controller["enhancePrompt"], finish: (r: PromptEnhanceResultMsg) => finish(r) };
  }

  it("does not write the rewrite over a draft that changed while it ran", async () => {
    const user = userEvent.setup();
    const pending = deferred();
    const { store, draft } = setup({ controller: stubController({ enhancePrompt: pending.enhancePrompt }) });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    await user.type(message(), "first");
    await user.click(await screen.findByRole("button", { name: "enhance prompt" }));
    await screen.findByRole("button", { name: "cancel enhancement" });
    await user.type(message(), " and more");
    await act(async () => pending.finish(result({ text: "Rewritten." })));
    expect(draft()).toBe("first and more");
    expect(await screen.findByText("Your draft changed while it was being enhanced, so the rewrite was not applied.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "restore the original draft" })).toBeNull();
  });

  it("drops the last run's undo when a new run starts, so a skipped rewrite cannot undo into old words", async () => {
    const user = userEvent.setup();
    const pending = deferred();
    const controller = stubController();
    const { store, draft } = setup({ controller });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    await user.type(message(), "A");
    await user.click(await screen.findByRole("button", { name: "enhance prompt" }));
    await screen.findByRole("button", { name: "restore the original draft" });
    await waitFor(() => expect(draft()).toBe("Rewritten."));
    // A second run, during which the reader keeps typing (without clearing the field).
    vi.mocked(controller.enhancePrompt).mockImplementation(pending.enhancePrompt);
    await user.click(screen.getByRole("button", { name: "enhance prompt" }));
    // `fireEvent.change` rather than `user.type`: user-event keeps its own copy of the field's value,
    // which a programmatic write (the rewrite) does not update, so it would type onto the stale "A".
    fireEvent.change(message(), { target: { value: `${message().value} more` } });
    await act(async () => pending.finish(result({ text: "Rewrite." })));
    expect(draft()).toBe("Rewritten. more");
    expect(screen.queryByRole("button", { name: "restore the original draft" })).toBeNull();
  });

  it("keeps Cancel for a running enhancement when the machine stops being ready", async () => {
    const user = userEvent.setup();
    const pending = deferred();
    const { store, draft } = setup({ controller: stubController({ enhancePrompt: pending.enhancePrompt }) });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    await user.type(message(), "keep");
    await user.click(await screen.findByRole("button", { name: "enhance prompt" }));
    // Another window switches the feature off mid-run.
    act(() => store.getState().setMachinePromptEnhancement("m-1", OFF));
    await user.click(await screen.findByRole("button", { name: "cancel enhancement" }));
    await waitFor(() => expect(enhanceButton()).toBeNull());
    expect(draft()).toBe("keep");
  });

  it("leaves the caret where the reader is when the answer arrives", async () => {
    const user = userEvent.setup();
    const pending = deferred();
    const { store } = setup({ controller: stubController({ enhancePrompt: pending.enhancePrompt }) });
    store.getState().setMachinePromptEnhancement("m-1", READY);
    const elsewhere = document.createElement("input");
    document.body.appendChild(elsewhere);
    try {
      await user.type(message(), "draft");
      await user.click(await screen.findByRole("button", { name: "enhance prompt" }));
      elsewhere.focus();
      await act(async () => pending.finish(result({ text: "Rewritten." })));
      await waitFor(() => expect(message().value).toBe("Rewritten."));
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });
});

describe("a machine whose access is still being checked", () => {
  it("is not offered the paid action until write access is confirmed", async () => {
    const RELAY_URL = "https://relay.example";
    const SERVER_ID = `${RELAY_URL}#u-1`;
    const user = {
      serverId: SERVER_ID, relayUrl: RELAY_URL, userId: "u-1",
      publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
      secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
      displayName: "Tester", relayOnly: true,
    };
    const store = createSessionStore();
    store.getState().addServer(user);
    store.getState().ensureContextForServer(user);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
    store.getState().setMachines([STUDIO], SERVER_ID);
    store.getState().setMachinePromptEnhancement("m-1", READY);
    const controller = stubController();
    render(
      <AppProvider value={{ store, controller }}>
        <DraftPanel machineId="m-1" />
      </AppProvider>,
    );
    await waitFor(() => expect(screen.getByLabelText("message")).toBeTruthy());
    expect(enhanceButton()).toBeNull();
  });
});


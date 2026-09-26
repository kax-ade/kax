import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineInfo, ProjectInfo, PromptEnhanceResultMsg } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import type { PromptEnhancementSnapshot } from "../store/context.js";
import { createSessionStore } from "../store/store.js";
import { DraftPanel } from "./draft/DraftPanel.js";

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

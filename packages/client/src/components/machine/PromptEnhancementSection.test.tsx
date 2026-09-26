import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptEnhancementSettingsMsg } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import type { PromptEnhancementSnapshot } from "../../store/context.js";
import { createSessionStore } from "../../store/store.js";
import { MachineSettingsPage } from "../workspacePages/MachineSettingsPage.js";

/**
 * Machine settings › Prompt enhancement (#1001): the per-machine switch, model and instruction.
 *
 * The page reads the machine's own answer, writes the whole form back under the version it was
 * computed from, and is the owner's alone -- anyone else sees it disabled with the sentence that
 * says who may.
 */

const OFF: PromptEnhancementSnapshot = { settings: { enabled: false }, version: "v0", ready: false, blocked: "disabled" };

const RELAY_URL = "https://relay.example";
const SERVER_ID = `${RELAY_URL}#u-1`;
const RELAY_USER = {
  serverId: SERVER_ID,
  relayUrl: RELAY_URL,
  userId: "u-1",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Tester",
  relayOnly: true,
};

/**
 * A machine reached over a relay -- not this box -- so what decides who may change it is the relay's
 * `manage` verdict, the same gate the daemon's owner check stands behind.
 */
function mount(options: {
  manage?: boolean;
  snapshot?: PromptEnhancementSnapshot;
  read?: () => Promise<PromptEnhancementSnapshot>;
  write?: () => Promise<PromptEnhancementSnapshot>;
} = {}) {
  const store = createSessionStore();
  store.getState().setMachines(
    [{ machineId: "m-this-box", name: "Mine", online: true, capabilities: [], lastSeenAt: "2026-09-27T00:00:00.000Z" }],
    "local",
  );
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  store.getState().setMachines(
    [
      {
        machineId: "m-1", name: "Studio", online: true, capabilities: ["claude", "codex"], lastSeenAt: "2026-09-27T00:00:00.000Z",
        models: [
          { vendor: "claude", id: "claude-sonnet-5", label: "Sonnet 5", source: "vendor" },
          { vendor: "codex", id: "gpt-5.6-luna", label: "GPT-5.6 Luna", source: "vendor" },
        ],
      },
    ],
    SERVER_ID,
  );
  store.getState().setMachineAccess([{ machineId: "m-1", permission: "write", manage: options.manage ?? true }], SERVER_ID);
  const file = (snapshot: PromptEnhancementSnapshot) => {
    store.getState().setMachinePromptEnhancement("m-1", snapshot);
    return snapshot;
  };
  const controller = {
    // An override still files its answer on the row, the way the controller does.
    readPromptEnhancement: vi.fn(async () => file(options.read ? await options.read() : (options.snapshot ?? OFF))),
    writePromptEnhancement: vi.fn(options.write ?? (async (_m: string, settings: PromptEnhancementSettingsMsg) =>
      file({ settings, version: "v1", ready: settings.enabled && settings.vendor !== undefined })),
    ),
  } as unknown as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <MachineSettingsPage
        route={{ page: "machine", machineId: "m-1", machineName: "Studio", section: "promptEnhancement", nonce: 1 }}
      />
    </AppProvider>,
  );
  return { store, controller };
}

async function choose(user: ReturnType<typeof userEvent.setup>, control: string, option: string | RegExp) {
  await user.click(screen.getByLabelText(control));
  await user.click(await screen.findByRole("option", { name: option }));
}

beforeEach(() => localStorage.clear());

describe("the prompt enhancement settings page", () => {
  it("reads the machine, then saves the whole form under the version it read", async () => {
    const user = userEvent.setup();
    const { controller, store } = mount();
    const toggle = await screen.findByRole("switch", { name: "offer enhance prompt" });
    expect(controller.readPromptEnhancement).toHaveBeenCalledWith("m-1");
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    await user.click(toggle);
    await choose(user, "prompt enhancement model", "claude-sonnet-5");
    await user.type(screen.getByLabelText("custom instruction"), "Prefer numbered steps.");
    await user.click(screen.getByRole("button", { name: "save prompt enhancement settings" }));

    await waitFor(() =>
      expect(controller.writePromptEnhancement).toHaveBeenCalledWith(
        "m-1",
        { enabled: true, vendor: "claude", model: "claude-sonnet-5", instruction: "Prefer numbered steps." },
        "v0",
      ),
    );
    expect(await screen.findByText("Saved.")).toBeTruthy();
    // Filed on the machine row, which is what every composer reads.
    expect(store.getState().machines.get("m-1")?.promptEnhancement?.ready).toBe(true);
    expect(screen.getByTestId("prompt-enhancement-status").textContent).toBe(
      "The composer offers Enhance prompt for chats on this machine.",
    );
  });

  it("switches provider and saves a custom model id", async () => {
    const user = userEvent.setup();
    const { controller } = mount({
      snapshot: { settings: { enabled: true, vendor: "claude" }, version: "v3", ready: true },
    });
    await screen.findByRole("switch", { name: "offer enhance prompt" });
    await choose(user, "prompt enhancement provider", "Codex");
    // The machine's own Codex models are offered.
    await user.click(screen.getByLabelText("prompt enhancement model"));
    expect(await screen.findByRole("option", { name: "gpt-5.6-luna" })).toBeTruthy();
    await user.click(await screen.findByRole("option", { name: "Custom model id…" }));
    await user.type(screen.getByLabelText("custom model id"), "gpt-6-luna");
    await user.click(screen.getByRole("button", { name: "save prompt enhancement settings" }));
    await waitFor(() =>
      expect(controller.writePromptEnhancement).toHaveBeenCalledWith(
        "m-1",
        { enabled: true, vendor: "codex", model: "gpt-6-luna" },
        "v3",
      ),
    );
  });

  it("is the owner's alone: anyone else sees it disabled, with who may", async () => {
    mount({ manage: false });
    const toggle = await screen.findByRole("switch", { name: "offer enhance prompt" });
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Only the machine's owner can change these settings.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "save prompt enhancement settings" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says a machine that never answers may be too old, and still offers Retry", async () => {
    mount({ read: async () => { throw new Error("machine.promptEnhancement.read m-1 timeout"); } });
    expect(await screen.findByText(/This machine did not answer. Its CADRE may be too old/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("saves under the version the form came from, so another window's change is a conflict, not overwritten", async () => {
    const user = userEvent.setup();
    const { controller, store } = mount();
    await screen.findByRole("switch", { name: "offer enhance prompt" });
    await user.type(screen.getByLabelText("custom instruction"), "Mine.");
    // Another window saves while this form is being edited.
    act(() => store.getState().setMachinePromptEnhancement("m-1", { settings: { enabled: false, vendor: "codex" }, version: "v9", ready: false, blocked: "disabled" }));
    await user.click(screen.getByRole("button", { name: "save prompt enhancement settings" }));
    await waitFor(() => expect(controller.writePromptEnhancement).toHaveBeenCalled());
    expect(vi.mocked(controller.writePromptEnhancement).mock.calls[0]?.[2]).toBe("v0");
  });

  it("keeps the reader's edits when a save fails for a reason other than a conflict", async () => {
    const user = userEvent.setup();
    mount({ write: async () => { throw new Error("machine.promptEnhancement.write m-1 was not sent: no connection to this machine"); } });
    await screen.findByRole("switch", { name: "offer enhance prompt" });
    await user.type(screen.getByLabelText("custom instruction"), "Keep me.");
    await user.click(screen.getByRole("button", { name: "save prompt enhancement settings" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/no connection/);
    expect((screen.getByLabelText("custom instruction") as HTMLTextAreaElement).value).toBe("Keep me.");
  });

  it("offers a retry when the machine could not be reached, rather than blaming its version", async () => {
    const user = userEvent.setup();
    let calls = 0;
    mount({
      read: async () => {
        calls += 1;
        if (calls === 1) throw new Error("machine.promptEnhancement.read m-1 was not sent: no connection to this machine");
        return OFF;
      },
    });
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not read this machine's settings/);
    expect(screen.queryByText(/may be too old/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls).toBe(2));
  });

  it("after a conflict, stays locked until the machine's settings and their version are adopted", async () => {
    const user = userEvent.setup();
    let reads = 0;
    let release: () => void = () => {};
    const { controller } = mount({
      read: async () => {
        reads += 1;
        if (reads === 1) return OFF;
        // The re-read after the conflict is slow.
        await new Promise<void>((resolve) => { release = resolve; });
        return { settings: { enabled: true, vendor: "codex" }, version: "v9", ready: true };
      },
      write: async () => { throw new Error("this machine's prompt enhancement settings changed while you were editing them"); },
    });
    await screen.findByRole("switch", { name: "offer enhance prompt" });
    await user.type(screen.getByLabelText("custom instruction"), "Mine.");
    await user.click(screen.getByRole("button", { name: "save prompt enhancement settings" }));
    await waitFor(() => expect(reads).toBe(2));
    // Locked while the machine's current settings are on their way: no editing on the stale baseline.
    expect((screen.getByLabelText("custom instruction") as HTMLTextAreaElement).disabled).toBe(true);
    await act(async () => release());
    await waitFor(() => expect(screen.getByRole("switch", { name: "offer enhance prompt" }).getAttribute("aria-checked")).toBe("true"));
    await user.type(screen.getByLabelText("custom instruction"), "Again.");
    await user.click(screen.getByRole("button", { name: "save prompt enhancement settings" }));
    await waitFor(() => expect(vi.mocked(controller.writePromptEnhancement).mock.calls.length).toBe(2));
    expect(vi.mocked(controller.writePromptEnhancement).mock.calls[1]?.[2]).toBe("v9");
  });
});

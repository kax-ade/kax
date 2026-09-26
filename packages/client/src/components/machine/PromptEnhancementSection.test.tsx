import { render, screen, waitFor } from "@testing-library/react";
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
function mount(options: { manage?: boolean; snapshot?: PromptEnhancementSnapshot; read?: () => Promise<PromptEnhancementSnapshot> } = {}) {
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
    readPromptEnhancement: vi.fn(options.read ?? (async () => file(options.snapshot ?? OFF))),
    writePromptEnhancement: vi.fn(async (_m: string, settings: PromptEnhancementSettingsMsg) =>
      file({ settings, version: "v1", ready: settings.enabled && settings.vendor !== undefined }),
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

  it("says so when the machine is too old to answer", async () => {
    mount({ read: async () => { throw new Error("machine.promptEnhancement.read m-1 timeout"); } });
    expect(await screen.findByText("This machine's CADRE is too old for prompt enhancement. Update it to use this.")).toBeTruthy();
  });
});

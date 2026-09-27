import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { MachineInfo, PromptEnhanceResultMsg } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import type { PromptEnhancementSnapshot } from "../../store/context.js";
import { createSessionStore } from "../../store/store.js";
import { SessionPanel } from "../SessionPanel.js";

/**
 * Enhance prompt in a **session's** composer (#1001), whose field belongs to assistant-ui rather
 * than to the store -- so the claim that matters here is that the rewrite lands in the library's own
 * composer state (what Send would send), and that undo puts the reader's words back there.
 */

const STUDIO: MachineInfo = {
  machineId: "local", name: "Studio", online: true,
  capabilities: ["claude", "codex"], lastSeenAt: "2026-09-27T09:00:00.000Z",
};

const READY: PromptEnhancementSnapshot = {
  settings: { enabled: true, vendor: "claude", model: "claude-sonnet-5" },
  version: "v1",
  ready: true,
};

/** Every method a `vi.fn()`, made on demand, with the two this feature uses answered. */
function stub(overrides: Record<string, unknown>): Controller {
  const made = new Map<string, unknown>(Object.entries(overrides));
  return new Proxy({} as Record<string, unknown>, {
    get(_target, key: string) {
      if (!made.has(key)) made.set(key, vi.fn(async () => undefined));
      return made.get(key);
    },
  }) as unknown as Controller;
}

function setup() {
  const store = createSessionStore();
  store.getState().setMachines([STUDIO]);
  store.getState().setMachinePromptEnhancement("local", READY);
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: {
      sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/repo/app", name: "x",
      status: "running", startedAt: "2026-09-27T10:00:00Z", lastSeq: 0, state: "alive",
    },
  });
  const enhancePrompt = vi.fn(
    async (): Promise<PromptEnhanceResultMsg> => ({
      type: "prompt.enhance.result", machineId: "local", requestId: "r", outcome: "ok", text: "A clearer prompt.",
    }),
  );
  const controller = stub({ readPromptEnhancement: vi.fn(async () => READY), enhancePrompt });
  render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
  return { controller, enhancePrompt };
}

describe("Enhance prompt in a session's composer", () => {
  it("rewrites the library's own draft on the session's machine, and undo gives the words back", async () => {
    const user = userEvent.setup();
    const { enhancePrompt, controller } = setup();
    const field = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(field, "add retries");
    await user.click(await screen.findByRole("button", { name: "enhance prompt" }));

    await waitFor(() => expect(field.value).toBe("A clearer prompt."));
    expect(enhancePrompt).toHaveBeenCalledWith(
      "local",
      "add retries",
      expect.objectContaining({ context: "Claude session in /repo/app" }),
    );
    // For review: nothing was sent to the session.
    expect(controller.sendInput).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "restore the original draft" }));
    expect(field.value).toBe("add retries");
  });
});

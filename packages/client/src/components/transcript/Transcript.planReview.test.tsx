import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { TranscriptComposer, TranscriptRuntimeProvider } from "./Transcript.js";
import { createStagingAttachmentAdapter } from "./attachmentAdapter.js";

function mount() {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m1", name: "local", online: true, capabilities: ["claude"], lastSeenAt: "now", promptEnhancement: { settings: { enabled: true, vendor: "claude", model: "sonnet" }, version: "v1", ready: true, planReview: true } }]);
  const enhancePrompt = vi.fn(async () => ({ type: "prompt.enhance.result", machineId: "m1", requestId: "r1", purpose: "plan", outcome: "ok", vendor: "claude", model: "sonnet", text: "1. Test first." }));
  const controller = { enhancePrompt } as unknown as Controller;
  const onSend = vi.fn(); const writeFile = vi.fn(async () => {});
  const attachments = createStagingAttachmentAdapter({ machineId: "m1", cwd: "/project", makeDir: async () => {}, writeFile });
  const view = render(<AppProvider value={{ store, controller }}><TranscriptRuntimeProvider events={[]} sessionId="s1" onSend={onSend} attachments={attachments}>
    <TranscriptComposer planReview={{ machineId: "m1", identity: "s1-claude-plan", context: "Claude in /project", disabled: false }} />
  </TranscriptRuntimeProvider></AppProvider>);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "fix parser" } });
  return { ...view, onSend, enhancePrompt, writeFile };
}

const arm = () => fireEvent.click(screen.getByRole("button", { name: "Review next plan" }));

describe("live composer plan gate", () => {
  it.each(["button", "enter", "ctrl-enter", "meta-enter"])("gates %s until approval", async (path) => {
    const h = mount(); arm();
    if (path === "button") fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    else fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", ctrlKey: path === "ctrl-enter", metaKey: path === "meta-enter" });
    await screen.findByText("Approve and start");
    expect(h.onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", ctrlKey: true });
    expect(h.onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Approve and start"));
    await waitFor(() => expect(h.onSend).toHaveBeenCalledTimes(1));
    expect(h.onSend.mock.calls[0]?.[0]).toBe("fix parser\n\nApproved plan (revision 1):\n1. Test first.");
  });

  it("holds media without staging, keeps it through Cancel, and stages it only on approval", async () => {
    const h = mount();
    const file = new File(["original file bytes"], "reference.txt", { type: "text/plain" });
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { files: [file] } });
    fireEvent(screen.getByRole("textbox"), paste);
    await screen.findByText("reference.txt");
    arm(); fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Approve and start");
    expect(h.writeFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Cancel plan"));
    expect(screen.getByText("reference.txt")).toBeDefined();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("fix parser");
    arm(); fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Approve and start");
    fireEvent.click(screen.getByText("Approve and start"));
    await waitFor(() => expect(h.onSend).toHaveBeenCalledTimes(1));
    expect(h.writeFile).toHaveBeenCalledTimes(2); // .gitignore plus the held file.
    expect(h.onSend.mock.calls[0]?.[0]).toMatch(/Approved plan[\s\S]*\/project\/\.cadre\/attachments\/.+reference\.txt$/);
    expect(h.enhancePrompt.mock.calls.every((call) => !JSON.stringify(call).includes("original file bytes"))).toBe(true);
  });
});

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { AppProvider } from "../../react/context.js";
import { DraftPanel } from "./DraftPanel.js";
const NOTES = { projectId: "p1", machineId: "m-1", name: "notes", path: "C:/work/notes", vcs: { kind: "none" as const, refKind: "none" as const, capabilities: { isolation: "none" as const, branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false } }, health: "ok" as const };
function stubController(over: Partial<Controller>): Controller {
  return { spawnTo: vi.fn(), readMachineProviders: vi.fn(async () => undefined), listCommands: vi.fn(async () => []), readPromptEnhancement: vi.fn(async () => undefined), ...over } as unknown as Controller;
}
function setup({ controller }: { projects: unknown; controller: Controller }) {
  localStorage.clear();
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m-1", name: "local", online: true, capabilities: ["claude"], lastSeenAt: "now" }]);
  store.getState().applyEvent({ type: "project.list.result", projects: [NOTES] });
  render(<AppProvider value={{ store, controller }}><DraftPanel machineId="m-1" /></AppProvider>);
  return { store };
}
const send = () => screen.getByLabelText("start chat");
const message = () => screen.getByLabelText("message") as HTMLTextAreaElement;


it("reviews one draft message without spawning or staging until approval, preserving native plan mode", async () => {
  const user = userEvent.setup();
  const writeFile = vi.fn(async () => {});
  const enhancePrompt = vi.fn(async () => ({ type: "prompt.enhance.result", machineId: "m-1", requestId: "plan", outcome: "ok", purpose: "plan", vendor: "claude", model: "sonnet", text: "1. Test first." }));
  const controller = stubController({ enhancePrompt, makeDir: vi.fn(async () => {}), writeFile } as unknown as Partial<Controller>);
  const { store } = setup({ projects: [NOTES], controller });
  act(() => {
    store.getState().setMachinePromptEnhancement("m-1", { settings: { enabled: true, vendor: "claude", model: "sonnet" }, version: "v1", ready: true, planReview: true });
    store.getState().setDraft("m-1", { path: NOTES.path, vendor: "claude", model: "default", text: "fix parser", permissionMode: "plan" });
  });
  await user.upload(document.querySelector("input[type=file]") as HTMLInputElement, new File(["held bytes"], "notes.txt", { type: "text/plain" }));
  await user.click(screen.getByRole("button", { name: "Review next plan" }));
  await user.click(send());
  await screen.findByText("Approve and start");
  expect(controller.spawnTo).not.toHaveBeenCalled(); expect(writeFile).not.toHaveBeenCalled();
  await user.click(screen.getByText("Cancel plan"));
  expect(message().value).toBe("fix parser");
  expect(screen.getByLabelText("attachments").textContent).toContain("notes.txt");
  await user.click(screen.getByRole("button", { name: "Review next plan" }));
  await user.click(send()); await screen.findByText("Approve and start");
  await user.click(screen.getByText("Approve and start"));
  await waitFor(() => expect(controller.spawnTo).toHaveBeenCalledTimes(1));
  expect(writeFile).toHaveBeenCalledTimes(2); // .gitignore plus the held file.
  expect(controller.spawnTo).toHaveBeenCalledWith(expect.anything(), "claude", expect.objectContaining({ permissionMode: "plan" }), "m-1",
    expect.objectContaining({ text: expect.stringContaining("Approved plan (revision 1):") }), undefined, expect.anything());
});

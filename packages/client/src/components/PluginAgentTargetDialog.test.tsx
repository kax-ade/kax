import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { AppProvider } from "../react/context.js";
import { seedSession, claudeSession } from "../scenarios/seed.js";
import { choosePluginAgentTarget, pluginAgentTarget } from "../plugins/agentTarget.js";
import { PluginAgentTargetDialog } from "./PluginAgentTargetDialog.js";

const identity = { machineId: "m1", pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", workspacePath: "/game", contextId: "local" };
function mount(noChats = false) {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m1", name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]);
  seedSession(store, claudeSession("good", "/game", { machineId: "m1", name: "Game chat", state: noChats ? "occupied" : "alive" }));
  seedSession(store, claudeSession("other", "/other", { machineId: "m1", name: "Other project", state: "alive" }));
  seedSession(store, claudeSession("dead", "/game", { machineId: "m1", name: "Stopped chat", state: noChats ? "occupied" : "dead" }));
  render(<AppProvider value={{ store, controller: {} as Controller }}><PluginAgentTargetDialog /></AppProvider>);
  return store;
}
afterEach(() => { pluginAgentTarget()?.finish(); });
it("requires confirmation and offers writable chats in the bound checkout, labeling resumable chats", async () => {
  mount();
  let selected!: Promise<string | undefined>;
  act(() => { selected = choosePluginAgentTarget(identity, "Review this sprite"); });
  expect(screen.getByText("Review this sprite")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
  await userEvent.click(screen.getByRole("combobox", { name: "Choose a chat" }));
  expect(screen.queryByRole("option", { name: "Other project" })).toBeNull();
  expect(await screen.findByRole("option", { name: "Stopped chat (resumes on send)" })).toBeTruthy();
  await userEvent.click(await screen.findByRole("option", { name: "Game chat" }));
  expect(pluginAgentTarget()).toBeDefined();
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await selected).toBe("good");
});
it("cancels a pending request when its frame is disposed", async () => {
  mount(); const abort = new AbortController(); let selected!: Promise<string | undefined>;
  act(() => { selected = choosePluginAgentTarget(identity, "Image", abort.signal); });
  act(() => abort.abort());
  expect(await selected).toBeUndefined();
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("removes a revoked target before confirmation", async () => {
  const store = mount(); let selected!: Promise<string | undefined>;
  act(() => { selected = choosePluginAgentTarget(identity, "Image"); });
  await userEvent.click(screen.getByRole("combobox", { name: "Choose a chat" }));
  await userEvent.click(await screen.findByRole("option", { name: "Game chat" }));
  act(() => store.getState().applyEvent({ type: "presence", sessionId: "good", viewers: [{ userId: store.getState().userId, name: "Me", role: "observer", verified: true }] }));
  expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
  // The picker asks for a new choice rather than going blank.
  expect(screen.getByRole("combobox", { name: "Choose a chat" }).textContent).toBe("Choose a chat");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(await selected).toBeUndefined();
});

it("explains that a chat must be created when this checkout has no candidates", async () => {
  mount(true); let selected!: Promise<string | undefined>;
  act(() => { selected = choosePluginAgentTarget(identity, "Send after creating a chat"); });
  expect(screen.getByText(/No writable chats in this checkout/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(await selected).toBeUndefined();
});
// The forwarded text is a plugin's, and a path or URL in it has no spaces for `pre-wrap` to break
// at. It wraps inside the preview instead of scrolling it sideways.
it("wraps an unbroken forwarded path inside the preview", () => {
  mount();
  const text = "/game/assets/sprites/a-very-long-unbroken-path-with-no-spaces/and/more/segments.png";
  act(() => { void choosePluginAgentTarget(identity, text); });
  expect(screen.getByText(text).className).toContain("[overflow-wrap:anywhere]");
});

import { builtinProviderManifest } from "@cadre/protocol";
import { act, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SessionPanel } from "./SessionPanel.js";

it.each(["claude", "codex", "gemini"] as const)("keeps %s transcripts readable and the composer inert until the plugin is enabled", async (vendor) => {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m1", name: "Studio", online: true, capabilities: [vendor], lastSeenAt: "2026-11-05T00:00:00Z" }]);
  store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s1", change: "created", summary: {
    sessionId: "s1", machineId: "m1", name: "History", vendor, cwd: "/repo", status: "running", state: "alive", lastSeq: 0, startedAt: "2026-11-05T00:00:00Z",
  } });
  store.getState().applyEvent({ type: "session.event", sessionId: "s1", seq: 0, ts: "2026-11-05T00:00:00Z", event: { kind: "assistant_text", data: { text: "Saved CADRE transcript" } } });
  const spies = new Map<string, unknown>();
  const controller = new Proxy({}, { get: (_, key: string) => {
    if (key === "readSessionRounds") return undefined;
    if (!spies.has(key)) spies.set(key, vi.fn(async () => undefined));
    return spies.get(key);
  } }) as Controller;
  render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s1" /></AppProvider>);
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(false);
  act(() => store.getState().setMachinePlugins("m1", [{ manifest: builtinProviderManifest(vendor), enabled: false }], true));
  await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(true));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /send/i }).disabled).toBe(true);
  expect(screen.getByText("Saved CADRE transcript")).toBeTruthy();
  expect(screen.getByText(/plugin is turned off/)).toBeTruthy();
  act(() => store.getState().applyEvent({ type: "session.event", sessionId: "s1", seq: 1, ts: "2026-11-05T00:00:00Z", event: { kind: "permission_request", data: { requestId: "r1", tool: "Bash" } } }));
  expect(screen.queryByText("Allow")).toBeNull();
  act(() => store.getState().setMachinePlugins("m1", [{ manifest: builtinProviderManifest(vendor), enabled: true }], true));
  await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("Message").disabled).toBe(false));
});

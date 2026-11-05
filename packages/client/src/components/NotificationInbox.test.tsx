import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import { PlatformProvider } from "../platform/context.js";
import { tauriPlatform } from "../platform/platform.tauri.js";
import { emptyConfigStore } from "../store/configStore.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { emptyContext, type JoinedServer } from "../store/context.js";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { notificationInbox } from "../notifications/inbox.js";
import { NotificationInbox } from "./NotificationInbox.js";

const joined = { serverId: "relay-user", relayUrl: "https://relay.test", userId: "user" } as JoinedServer;
const summary = { sessionId: "s1", name: "Garden", machineId: "m1", vendor: "claude", cwd: "/w", status: "running", state: "alive", lastSeq: 2, startedAt: "2026-11-06T00:00:00Z" } as SessionSummary;
function harness() {
  const store = createSessionStore();
  const openSession = vi.fn();
  const switchContext = vi.fn(async () => {});
  const badge = vi.fn(async (_count: number) => {});
  const inbox = notificationInbox(store);
  store.setState({ sessions: new Map([["s1", summary]]) });
  const view = render(<PlatformProvider value={{ ...tauriPlatform, config: emptyConfigStore, notifications: { show: async () => {}, onActivated: () => () => {}, setBadgeCount: badge } }}><AppProvider value={{ store, controller: { openSession, switchContext } as unknown as Controller }}><NotificationInbox /></AppProvider></PlatformProvider>);
  return { store, inbox, view, openSession, switchContext, badge };
}
const request = { type: "session.event", sessionId: "s1", seq: 1, ts: "2026-11-06T00:00:00Z", event: { kind: "agent_question", data: { requestId: "q1", questions: [{ id: "q", prompt: "Which flowers?" }] } } } as SessionEventMsg;

describe("NotificationInbox", () => {
  it("marks activity read on opening, retains waiting requests, and clears the badge after resolution", async () => {
    const h = harness();
    await act(async () => { h.store.setState({ transcripts: new Map([["s1", [request]]]) }); h.inbox.reconcile(); });
    act(() => h.inbox.activity({ id: "done1", title: "Finished", body: "All done", kind: "done" }, { contextId: "local", sessionId: "s1" }));
    fireEvent.click(screen.getByRole("button", { name: "Notifications (2 need attention)" }));
    expect(await screen.findByText("Waiting for you")).toBeDefined();
    expect(h.inbox.getSnapshot().find((entry) => entry.id === "done1")?.read).toBe(true);
    expect(screen.getByRole("button", { name: /Question: Garden/ }).textContent).toContain("Which flowers?");
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    await waitFor(() => expect(h.badge).toHaveBeenLastCalledWith(1));
    act(() => { h.store.setState({ transcripts: new Map([["s1", [request, { ...request, seq: 2, event: { kind: "question_answered", data: { requestId: "q1" } } } as SessionEventMsg]]]) }); h.inbox.reconcile(); });
    await waitFor(() => expect(h.badge).toHaveBeenLastCalledWith(0));
  });
  it("never opens an unavailable session and activates a valid row without answering its request", async () => {
    const h = harness();
    act(() => h.inbox.activity({ id: "gone", title: "Deleted session", body: "Old activity", kind: "done" }, { contextId: "local", sessionId: "missing" }));
    fireEvent.click(screen.getByRole("button", { name: /Notifications \(/ }));
    expect(screen.getByRole("button", { name: /Deleted session/ }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Deleted session/ }));
    expect(h.openSession).not.toHaveBeenCalled();
    act(() => { h.store.setState({ transcripts: new Map([["s1", [request]]]) }); h.inbox.reconcile(); });
    fireEvent.click(screen.getByRole("button", { name: /Question: Garden/ }));
    await waitFor(() => expect(h.openSession).toHaveBeenCalledWith("s1"));
    expect(h.inbox.getSnapshot().find((entry) => entry.waiting)?.read).toBe(true);
    expect(h.inbox.getSnapshot().find((entry) => entry.waiting)?.waiting).toBe(true);
  });
  it("hides remote entries when remote features are disabled", async () => {
    const h = harness();
    act(() => h.inbox.activity({ id: "remote", title: "Private remote activity", body: "Hidden", kind: "done" }, { contextId: "relay-user", sessionId: "s1" }));
    fireEvent.click(screen.getByRole("button", { name: "Notifications (0 need attention)" }));
    expect(await screen.findByText("No notifications yet.")).toBeDefined();
    expect(screen.queryByText("Private remote activity")).toBeNull();
  });
  it("hides signed-out memberships even when their cached context remains", async () => {
    const h = harness();
    const remote = emptyContext("relay", joined.serverId);
    remote.sessions.set("s1", summary);
    act(() => h.store.setState({ remoteFeaturesExperiment: true, servers: [], contexts: new Map([...h.store.getState().contexts, [joined.serverId, remote]]) }));
    act(() => h.inbox.activity({ id: "signed-out", title: "Signed-out account activity", body: "Private", kind: "done" }, { contextId: joined.serverId, sessionId: "s1" }));
    fireEvent.click(screen.getByRole("button", { name: "Notifications (0 need attention)" }));
    expect(await screen.findByText("No notifications yet.")).toBeDefined();
    expect(screen.queryByText("Signed-out account activity")).toBeNull();
  });
  it("shows a joined offline workspace entry disabled before its context loads", async () => {
    const h = harness();
    act(() => h.store.setState({ remoteFeaturesExperiment: true, servers: [joined] }));
    act(() => h.inbox.activity({ id: "offline", title: "Offline activity", body: "Retained", kind: "done" }, { contextId: joined.serverId, sessionId: "s1" }));
    fireEvent.click(screen.getByRole("button", { name: /Notifications \(/ }));
    const row = screen.getByRole("button", { name: /Offline activity/ });
    expect(row.hasAttribute("disabled")).toBe(true);
    expect(row.textContent).toContain("Session unavailable");
  });
  it("opens a cached local session from a remote workspace", async () => {
    const h = harness();
    const local = h.store.getState().contexts.get("local")!;
    local.sessions.set("s1", summary);
    act(() => h.store.setState({ active: { contextId: joined.serverId }, sessions: new Map(), remoteFeaturesExperiment: true, servers: [joined] }));
    h.switchContext.mockImplementation(async () => { h.store.setState({ active: { contextId: "local" }, sessions: local.sessions }); });
    act(() => h.inbox.activity({ id: "local", title: "Local finished", body: "Done", kind: "done" }, { contextId: "local", sessionId: "s1" }));
    fireEvent.click(screen.getByRole("button", { name: /Notifications \(/ }));
    fireEvent.click(screen.getByRole("button", { name: /Local finished/ }));
    await waitFor(() => expect(h.openSession).toHaveBeenCalledWith("s1"));
    expect(h.switchContext).toHaveBeenCalledWith({ contextId: "local" });
  });
  it("does not follow an asynchronous switch after the dialog was dismissed", async () => {
    const h = harness();
    const remote = emptyContext("relay", "relay-user");
    remote.sessions.set("s1", summary);
    act(() => h.store.setState({ remoteFeaturesExperiment: true, servers: [joined], contexts: new Map([...h.store.getState().contexts, ["relay-user", remote]]) }));
    let finish!: () => void;
    h.switchContext.mockImplementation(async () => { await new Promise<void>((resolve) => { finish = resolve; }); h.store.setState({ active: { contextId: "relay-user" }, sessions: remote.sessions }); });
    act(() => h.inbox.activity({ id: "remote", title: "Remote finished", body: "Done", kind: "done" }, { contextId: "relay-user", sessionId: "s1" }));
    fireEvent.click(screen.getByRole("button", { name: /Notifications \(/ }));
    fireEvent.click(screen.getByRole("button", { name: /Remote finished/ }));
    await waitFor(() => expect(h.switchContext).toHaveBeenCalled());
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await act(async () => { finish(); });
    expect(h.openSession).not.toHaveBeenCalled();
  });
});

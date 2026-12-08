/**
 * Automated sessions use the same filter after restoring a selection and when local workspace settings change it.
 */

import { emptyConfigStore } from "../store/configStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore, settingsFromDocument } from "../store/store.js";
import { PlatformProvider } from "../platform/context.js";
import type { Platform } from "../platform/types.js";
import { ChatList } from "./ChatList.js";
import { WorkspaceDialogHost } from "./workspacePages/WorkspaceDialogHost.js";
import { resetWorkspacePage } from "./workspacePages/route.js";
import { MachineSwitcher } from "./MachineSwitcher.js";

const webPlatform: Platform = {
  kind: "web",
  hasLocalDaemon: false,
  localDaemon: null,
  credentials: emptyCredentialStore,
  config: emptyConfigStore,
  async getAppVersion() { return "test"; },
  themeReader() { return null; },
  async exportTheme() {},
  async openExternal() {},
};

const project: ProjectInfo = {
  projectId: "p-1",
  machineId: "m-1",
  name: "cadre",
  path: "C:/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
  },
  defaultRef: "main",
  health: "ok",
};

const JUST_NOW = new Date(Date.now() - 60_000).toISOString();

function session(sessionId: string, name: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd: "C:/work/cadre",
    projectId: "p-1",
    name,
    status: "ended",
    startedAt: JUST_NOW,
    modifiedAt: JUST_NOW,
    lastSeq: -1,
    state: "dead" as const,
    ...over,
  };
}

function seeded(over: Parameters<typeof createSessionStore>[0] = {}) {
  const store = createSessionStore(over);
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: JUST_NOW },
  ]);
  store.getState().applyEvent({ type: "project.list.result", projects: [project] });
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: [
      session("s-person", "Fix the transport race", { spawnSource: "claude-cli" }),
      session("s-agent", "Review the sidebar diff", { spawnSource: "claude-sdk", automated: true }),
      session("s-unknown", "Old transcript"),
    ],
  });
  return store;
}

function renderWith(store: ReturnType<typeof createSessionStore>, node: React.ReactNode) {
  render(
    <PlatformProvider value={webPlatform}>
      <AppProvider value={{ store, controller: { openSession: vi.fn(), renameSession: vi.fn() } as unknown as Controller }}>
        {node}
      </AppProvider>
    </PlatformProvider>,
  );
}

beforeEach(() => { localStorage.clear(); resetWorkspacePage(); });

describe("automated sessions in the list", () => {
  it("hides them by default without a footer, while unclassified sessions stay", () => {
    renderWith(seeded(), <ChatList onOpenSession={vi.fn()} />);
    expect(screen.getByText("Fix the transport race")).toBeDefined();
    expect(screen.getByText("Old transcript")).toBeDefined();
    expect(screen.queryByText("Review the sidebar diff")).toBeNull();
    expect(screen.queryByText(/from scripts and agents hidden/)).toBeNull();
  });

  it("toggles them from local workspace settings and persists the choice", async () => {
    const store = seeded();
    renderWith(store, <><MachineSwitcher /><ChatList onOpenSession={vi.fn()} /><WorkspaceDialogHost /></>);
    const user = userEvent.setup();
    await user.click(screen.getByLabelText("Switch machine"));
    await user.click(await screen.findByRole("menuitem", { name: "workspace settings" }));
    const toggle = await screen.findByRole("switch", { name: "Show sessions started by scripts and agents" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await user.click(toggle);
    expect(screen.getByText("Review the sidebar diff")).toBeDefined();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(store.getState().showAutomatedSessions).toBe(true);
    const saved = settingsFromDocument(localStorage.getItem("cadre.settings") ?? undefined);
    expect(saved.showAutomatedSessions).toBe(true);
  });

  it("hides an automated session even when it is selected", () => {
    const store = seeded();
    renderWith(store, <ChatList onOpenSession={vi.fn()} />);
    act(() => store.getState().setActiveSession("s-agent"));
    expect(screen.queryByText("Review the sidebar diff")).toBeNull();
    act(() => store.getState().setActiveSession("s-person"));
    expect(screen.queryByText("Review the sidebar diff")).toBeNull();
  });

  it("hides a restored session once its automated provenance arrives", () => {
    const store = seeded();
    act(() => store.getState().setActiveSession("s-late"));
    act(() => store.getState().setActiveSession("s-person"));
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-late", "Restored agent run", { spawnSource: "claude-sdk" })],
    });
    renderWith(store, <ChatList onOpenSession={vi.fn()} />);
    expect(screen.queryByText("Restored agent run")).toBeNull();
  });

  it("never hides a session CADRE tracks, even with an automated transcript", () => {
    const store = seeded();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-taken", "Taken over run", { spawnSource: "claude-sdk", automated: true, tracked: true })],
    });
    renderWith(store, <ChatList onOpenSession={vi.fn()} />);
    expect(screen.getByText("Taken over run")).toBeDefined();
  });

  it("hides headless Gemini sessions while keeping interactive and restarted kept ones visible", () => {
    const store = seeded();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [
        session("g-cli", "Interactive Antigravity CLI", { vendor: "gemini", spawnSource: "gemini-cli" }),
        session("g-ide", "Interactive Antigravity IDE", { vendor: "gemini", spawnSource: "gemini-desktop" }),
        session("g-headless", "Agent agy -p run", { vendor: "gemini", spawnSource: "gemini-headless", automated: true }),
        session("g-kept", "CADRE Gemini after restart", { vendor: "gemini", spawnSource: "gemini-headless", automated: false, tracked: false }),
      ],
    });
    renderWith(store, <ChatList onOpenSession={vi.fn()} />);
    expect(screen.getByText("Interactive Antigravity CLI")).toBeDefined();
    expect(screen.getByText("Interactive Antigravity IDE")).toBeDefined();
    expect(screen.getByText("CADRE Gemini after restart")).toBeDefined();
    expect(screen.queryByText("Agent agy -p run")).toBeNull();
  });
});

describe("the saved preference", () => {
  it("reads anything but a literal true as hidden", () => {
    for (const value of ["yes", 1, null, "true"]) {
      const settings = settingsFromDocument(JSON.stringify({ showAutomatedSessions: value }));
      expect(createSessionStore({ settings }).getState().showAutomatedSessions).toBe(false);
    }
  });

  it("does not list sessions from an unclaimed folder just because automated sessions are shown", () => {
    const store = seeded();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [
        session("s-loose", "Agent run in a stray folder", { spawnSource: "claude-sdk", automated: true, projectId: undefined, cwd: "C:/scratch/loose" }),
        session("s-loose-child", "Its subagent", { spawnSource: "claude-sdk", automated: true, projectId: undefined, cwd: "C:/scratch/loose", parentSessionId: "s-loose" }),
      ],
    });
    renderWith(store, <ChatList onOpenSession={vi.fn()} />);
    act(() => store.getState().setShowAutomatedSessions(true));
    expect(screen.queryByText("Agent run in a stray folder")).toBeNull();
    act(() => store.getState().setAutoRegisterFolders(true));
    act(() => store.getState().keepLocalFolders(["cwd:c:/scratch/loose"]));
    expect(screen.getByText("Agent run in a stray folder")).toBeDefined();
  });

  it("hides a run stamped with the legacy local machine id", () => {
    const store = seeded();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-legacy", "Legacy agent run", { spawnSource: "claude-sdk", automated: true, machineId: "local" })],
    });
    renderWith(store, <ChatList onOpenSession={vi.fn()} />);
    expect(screen.queryByText("Legacy agent run")).toBeNull();
  });
});

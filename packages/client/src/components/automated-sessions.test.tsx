/**
 * #977: sessions scripts and agents started are hidden from the list by default, a line at its foot
 * says how many and reveals them, the Settings switch persists the choice, and a session the reader
 * opened stays listed. Its own small file for `mention-badge.test.tsx`'s sharding reason.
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
import { AppearanceSettings } from "./settings/AppearanceSettings.js";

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

beforeEach(() => localStorage.clear());

describe("automated sessions in the list", () => {
  it("hides them by default and says how many, while unclassified sessions stay", () => {
    renderWith(seeded(), <ChatList onOpenSession={vi.fn()} />);
    expect(screen.getByText("Fix the transport race")).toBeDefined();
    expect(screen.getByText("Old transcript")).toBeDefined();
    expect(screen.queryByText("Review the sidebar diff")).toBeNull();
    expect(screen.getByTestId("automated-sessions-toggle").textContent).toBe("1 from scripts and agents hidden");
  });

  it("reveals them from the foot of the list, and persists the choice", async () => {
    const store = seeded();
    renderWith(store, <ChatList onOpenSession={vi.fn()} />);
    await userEvent.setup().click(screen.getByTestId("automated-sessions-toggle"));
    expect(screen.getByText("Review the sidebar diff")).toBeDefined();
    expect(screen.getByTestId("automated-sessions-toggle").textContent).toBe("Hide 1 from scripts and agents");
    expect(store.getState().showAutomatedSessions).toBe(true);
    const saved = settingsFromDocument(localStorage.getItem("cadre.settings") ?? undefined);
    expect(saved.showAutomatedSessions).toBe(true);
  });

  it("keeps an automated session listed once the reader has opened it", () => {
    const store = seeded();
    renderWith(store, <ChatList onOpenSession={vi.fn()} />);
    act(() => store.getState().setActiveSession("s-agent"));
    expect(screen.getByText("Review the sidebar diff")).toBeDefined();
    // Still there after they move on: they chose it.
    act(() => store.getState().setActiveSession("s-person"));
    expect(screen.getByText("Review the sidebar diff")).toBeDefined();
    expect(screen.queryByTestId("automated-sessions-toggle")).toBeNull();
  });

  /** A restored layout opens a session before its summary arrives; that choice must still count. */
  it("keeps a session opened before the roster classified it", () => {
    const store = seeded();
    act(() => store.getState().setActiveSession("s-late"));
    act(() => store.getState().setActiveSession("s-person"));
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-late", "Restored agent run", { spawnSource: "codex-exec", automated: true })],
    });
    renderWith(store, <ChatList onOpenSession={vi.fn()} />);
    expect(screen.getByText("Restored agent run")).toBeDefined();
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
});

describe("the Settings switch", () => {
  it("is off by default, and switching it on lists them and survives a restart", async () => {
    const store = seeded();
    renderWith(store, <AppearanceSettings />);
    const toggle = screen.getByRole("switch", { name: "Show sessions started by scripts and agents" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await userEvent.setup().click(toggle);
    expect(store.getState().showAutomatedSessions).toBe(true);
    const saved = settingsFromDocument(localStorage.getItem("cadre.settings") ?? undefined);
    expect(createSessionStore({ settings: saved }).getState().showAutomatedSessions).toBe(true);
  });

  it("reads anything but a literal true as hidden", () => {
    for (const value of ["yes", 1, null, "true"]) {
      const settings = settingsFromDocument(JSON.stringify({ showAutomatedSessions: value }));
      expect(createSessionStore({ settings }).getState().showAutomatedSessions).toBe(false);
    }
  });

  /**
   * Only sessions in folders the list shows count: one in an unclaimed folder nobody imported is not
   * a row either setting would draw, so counting it offers to reveal nothing. Its subagents neither.
   */
  it("does not count automated sessions in a folder the list does not show", async () => {
    const store = seeded();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [
        session("s-loose", "Agent run in a stray folder", { spawnSource: "claude-sdk", automated: true, projectId: undefined, cwd: "C:/scratch/loose" }),
        session("s-loose-child", "Its subagent", { spawnSource: "claude-sdk", automated: true, projectId: undefined, cwd: "C:/scratch/loose", parentSessionId: "s-loose" }),
      ],
    });
    renderWith(store, <ChatList onOpenSession={vi.fn()} />);
    expect(screen.getByTestId("automated-sessions-toggle").textContent).toBe("1 from scripts and agents hidden");
    await userEvent.setup().click(screen.getByTestId("automated-sessions-toggle"));
    expect(screen.queryByText("Agent run in a stray folder")).toBeNull();
    expect(screen.getByTestId("automated-sessions-toggle").textContent).toBe("Hide 1 from scripts and agents");
    // Once the folder is listed, its run is a row like any other, and counts.
    act(() => store.getState().setAutoRegisterFolders(true));
    act(() => store.getState().keepLocalFolders(["cwd:c:/scratch/loose"]));
    expect(screen.getByText("Agent run in a stray folder")).toBeDefined();
    expect(screen.getByTestId("automated-sessions-toggle").textContent).toBe("Hide 2 from scripts and agents");
  });

  /** An older client spawned with `machineId: "local"`; the list files those under this machine, so the count does. */
  it("counts a run stamped with the legacy local machine id", () => {
    const store = seeded();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-legacy", "Legacy agent run", { spawnSource: "claude-sdk", automated: true, machineId: "local" })],
    });
    renderWith(store, <ChatList onOpenSession={vi.fn()} />);
    expect(screen.getByTestId("automated-sessions-toggle").textContent).toBe("2 from scripts and agents hidden");
  });
});

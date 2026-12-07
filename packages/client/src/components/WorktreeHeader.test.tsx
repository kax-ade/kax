import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ProjectInfo, SessionSummary, WorktreeInfo } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { WorktreeHeader } from "./WorktreeHeader.js";
import type { NodeRuntimeResolutionMsg } from "@cadre/protocol";

/** A daemon that found no Node anywhere: what a fake controller answers `machine.node.*` with. */
const NO_NODE: NodeRuntimeResolutionMsg = {
  node: null, configured: null, system: null, systemError: "no `node` on PATH", managed: null,
  managedVersion: "22.12.0", minimumMajor: 22,
};

function noopController(): Controller {
  return {
    connect: vi.fn(async () => {}),
  searchSessions: vi.fn(async () => ({ hits: [], coverage: [], done: true })),
    connectRelay: vi.fn(async () => {}),
    connectRelayFanout: vi.fn(async () => {}),
    connectActive: vi.fn(async () => {}),
    reconnect: vi.fn(async () => {}),
    refreshMachineAccess: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    switchContext: vi.fn(async () => {}),
    disconnectContext: vi.fn(async () => {}),
    spawn: vi.fn(),
    spawnTo: vi.fn(),
    openSession: vi.fn(),
    branchSession: vi.fn(async () => "s-branched"),
    exportBranch: vi.fn(),
    rewindSession: vi.fn(),
    resumeSession: vi.fn(),
    renameSession: vi.fn(),
    setSessionDone: vi.fn(() => true),
    keepTranscriptCopy: vi.fn(() => true),
    setLoopStatus: vi.fn(() => true),
    setGoal: vi.fn(() => true),
    setGoalStatus: vi.fn(() => true),
    setLoop: vi.fn(() => true),
    recheckSession: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    sendInput: vi.fn(),
    removeQueued: vi.fn(),
    clearQueued: vi.fn(),
    flushQueued: vi.fn(),
    steerQueued: vi.fn(),
    deferQueued: vi.fn(),
    interrupt: vi.fn(),
    refreshMcp: vi.fn(),
    contextControl: vi.fn(),
    stopSubagent: vi.fn(),
    backgroundSubagent: vi.fn(),
    sendSubagentInput: vi.fn(),
    restartAgent: vi.fn(),
    restartMachineCodexDaemon: vi.fn(async () => {}),
    planProviderCliUpdate: vi.fn(async () => { throw new Error("no CLI update in this test"); }),
    updateProviderCli: vi.fn(async () => { throw new Error("no CLI update in this test"); }),
    setModel: vi.fn(),
    rebindModel: vi.fn(),
    setPermissionMode: vi.fn(),
    ptyAttach: vi.fn(() => () => {}),
    ptyResync: vi.fn(),
    sendPtyInput: vi.fn(),
    resizePty: vi.fn(),
    enterPtyMode: vi.fn(),
    decide: vi.fn(),
    answerQuestion: vi.fn(),
    takeover: vi.fn(),
    grantRole: vi.fn(),
    acquireTurn: vi.fn(),
    releaseTurn: vi.fn(),
    addProject: vi.fn(),
    removeProject: vi.fn(),
    reconnectProject: vi.fn(),
    listProjects: vi.fn(),
    listWorktrees: vi.fn(),
    createWorktree: vi.fn(),
    removeWorktree: vi.fn(),
    mergeWorktree: vi.fn(),
    openReview: vi.fn(),
    browseRoots: vi.fn(async () => ({ home: "", roots: [], separator: "/" })),
    openNative: vi.fn(async () => {}),
    browseDir: vi.fn(async () => ({ machineId: "", path: "", parent: null, entries: [] })),
    makeDir: vi.fn(async () => {}),
    writeFile: vi.fn(async () => {}),
    addDaemonProject: vi.fn(async () => ({ projectId: "", path: "" })),
    readMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
    readMachineName: vi.fn(async () => ({ name: null, hostname: "stub", version: "v0" })),
    inspectProject: vi.fn(),
    vetFolders: vi.fn(async () => []),
    checkMachineEnvironment: vi.fn(async () => []),
    fixMachineEnvironment: vi.fn(async () => { throw new Error("not in this test"); }),
    undoMachineEnvironment: vi.fn(async () => { throw new Error("not in this test"); }),
    writeMachineName: vi.fn(async () => ({ name: null, hostname: "stub", version: "v0" })),
    readMachineNode: vi.fn(async () => ({ resolution: NO_NODE, version: "v0", installing: false })),
    writeMachineNode: vi.fn(async () => ({ resolution: NO_NODE, version: "v0", installing: false })),
    installMachineNode: vi.fn(async () => ({ resolution: NO_NODE, version: "v0", installing: false })),
    readMachineComputerUse: vi.fn(async () => ({ resolution: { driver: null, error: "not installed", managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null }, enabled: true, installing: false, active: false })),
    writeMachineComputerUse: vi.fn(async () => ({ resolution: { driver: null, error: "not installed", managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null }, enabled: true, installing: false, active: false })),
    installMachineComputerUse: vi.fn(async () => ({ resolution: { driver: null, error: "not installed", managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null }, enabled: true, installing: false, active: false })),
    grantMachineComputerUse: vi.fn(async () => ({ resolution: { driver: null, error: "not installed", managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null }, enabled: true, installing: false, active: false })),
    readPromptEnhancement: vi.fn(async () => ({ settings: { enabled: false }, version: "v0", ready: false, blocked: "disabled" })),
    writePromptEnhancement: vi.fn(async () => ({ settings: { enabled: false }, version: "v0", ready: false, blocked: "disabled" })),
    enhancePrompt: vi.fn(async () => ({ type: "prompt.enhance.result" as const, machineId: "m", requestId: "r", outcome: "cancelled" as const })),
    renameMachine: vi.fn(async () => {}),
    refreshMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
    writeMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
    readMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    probeMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    readMachinePlugins: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    listCommands: vi.fn(async () => []),
    setMachineSkillEnabled: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    setMachinePluginEnabled: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    installMachinePlugin: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    uninstallMachinePlugin: vi.fn(async () => ({ plugins: [], broken: [], unreadable: [], installing: [] })),
    readPluginConfig: vi.fn(async () => ({ values: {}, secretsSet: [] })),
    writePluginConfig: vi.fn(async () => ({ values: {}, secretsSet: [] })),
    writeMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    writeMachineProviderExecutable: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    loadOlderHistory: vi.fn(async () => ({ fetched: 0, hasMore: false })),
    readTaskOutput: vi.fn(async () => ({ text: "", offset: 0, size: 0 })),
    readVcsSummary: vi.fn(async (sessionId: string) => ({ type: "vcs.summary.result" as const, requestId: "r", sessionId, notRepo: true })),
    readVcsDiff: vi.fn(async (sessionId: string, target: string) => ({ type: "vcs.diff.result" as const, requestId: "r", sessionId, target, files: [] })),
    readVcsStatus: vi.fn(async (_m: string, root: string) => ({ type: "vcs.status.result" as const, requestId: "r", root, kind: "none", available: false, files: [] })),
    readVcsRemote: vi.fn(async (sessionId: string) => ({ type: "vcs.remote.result" as const, requestId: "r", sessionId, unavailable: "gh is not installed" })),
    readSessionHistory: vi.fn(async () => ({ type: "session.history.result" as const, requestId: "r", machineId: "m", sessionId: "s", events: [], hasMore: false })),
    discoverProviderModels: vi.fn(async () => ({
      vendor: "claude" as const,
      profileId: "p1",
      endpoint: "https://gw.example/v1/models",
      modelIds: [],
      reported: 0,
    })),
    createWorkspace: vi.fn(async () => ({ workspaceId: "", name: "", role: "owner" as const, createdAt: "", projects: [] })),
    joinWorkspace: vi.fn(async () => {}),
    renameWorkspace: vi.fn(async () => {}),
    createWorkspaceInvite: vi.fn(async () => ({ code: "", workspaceId: "", role: "member" as const, expiresAt: "" })),
    listWorkspaceMembers: vi.fn(async () => []),
    listProjectMembers: vi.fn(async () => []),
    setProjectMemberRole: vi.fn(async () => {}),
    transferProjectOwnership: vi.fn(async () => {}),
    ensureDirectory: vi.fn(async () => {}),
    addWorkspaceMember: vi.fn(async () => {}),
    setWorkspaceMemberRole: vi.fn(async () => {}),
    removeWorkspaceMember: vi.fn(async () => {}),
    createOrgProject: vi.fn(async () => ({ projectId: "", workspaceId: "", name: "", createdAt: "", checkouts: [] })),
    renameOrgProject: vi.fn(async () => {}),
    createCheckout: vi.fn(async () => ({ checkoutId: "", projectId: "", machineId: "", path: "", daemonProjectId: null, createdAt: "" })),
    deleteCheckout: vi.fn(async () => {}),
    deleteOrgProject: vi.fn(async () => {}),
    removeDaemonProject: vi.fn(async () => {}),
  };
}

const gitProject: ProjectInfo = {
  projectId: "p-1",
  machineId: "local",
  name: "cadre",
  path: "/repo",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: {
      isolation: "worktree",
      branches: true,
      aheadBehind: true,
      merge: true,
      fileStatus: true,
      stage: true,
      needsConnection: false,
    },
  },
  defaultRef: "main",
  health: "ok",
};

const wt: WorktreeInfo = {
  worktreeId: "w-1",
  projectId: "p-1",
  ref: "feat/x",
  path: "/wt/feat-x",
  isPrimary: false,
  status: { state: "clean", changedFiles: 0 },
  lastActivityAt: "2026-06-09T10:00:00Z",
};

describe("WorktreeHeader", () => {
  it("shows refKind label + ref + dirty count for a VCS session", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [gitProject] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [wt] });
    store.getState().applyEvent({
      type: "worktree.status",
      worktreeId: "w-1",
      status: { state: "dirty", changedFiles: 5 },
    });
    const session: SessionSummary = {
      sessionId: "s-1",
      machineId: "local",
      vendor: "claude",
      cwd: "/wt/feat-x",
      name: "feat/x",
      status: "running",
      startedAt: "2026-06-09T10:00:00Z",
      lastSeq: 0,
      state: "alive" as const,
      projectId: "p-1",
      worktreeId: "w-1",
    };
    render(<AppProvider value={{ store, controller: noopController() }}><WorktreeHeader session={session} /></AppProvider>);

    expect(screen.getByText("feat/x")).toBeDefined();
    expect(screen.getByText(/branch/i)).toBeDefined();
    expect(screen.getByText(/cadre/)).toBeDefined();
    expect(screen.getByText(/5/)).toBeDefined();
    // The badge never shrinks: the branch name beside it truncates, so "dirty 5" stays one line.
    const badge = screen.getByText(/5/).closest("span")!;
    expect(badge.className).toContain("shrink-0");
    expect(badge.className).toContain("whitespace-nowrap");
  });

  it("falls back to folder/path display when there is no worktree", () => {
    const session: SessionSummary = {
      sessionId: "s-2",
      machineId: "local",
      vendor: "claude",
      cwd: "/notes",
      name: "notes",
      status: "running",
      startedAt: "2026-06-09T10:00:00Z",
      lastSeq: 0,
      state: "alive" as const,
    };
    render(<AppProvider value={{ store: createSessionStore(), controller: noopController() }}><WorktreeHeader session={session} /></AppProvider>);

    expect(screen.getByText("notes")).toBeDefined();
    expect(screen.getByText("/notes")).toBeDefined();
    expect(screen.queryByText(/branch/i)).toBeNull();
  });
});

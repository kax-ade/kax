import { expect, open, test } from "nsh/test";
import { KaxClient, LocalDaemon, LocalGit, NativePlugins, RelayAccounts } from "kax-native";
import { bytesToBase64, foldAttachmentPaths } from "./src/attachments";
import { parseSearchQuery } from "./src/components/pages/SearchPage";
import { describeToolCall } from "./src/components/transcript/ToolRun";
import {
  approvalNotificationId,
  parseApprovalNotificationSessionId,
} from "./src/desktop";
import { extractToolFileTarget, parseFileTarget } from "./src/links";
import { DEFAULT_SETTINGS, nextThemePreference, normalizeSettings } from "./src/settings";
import {
  buildTranscriptDisplay,
  emptyTranscriptState,
  reduceSessionEvent,
} from "./src/transcript";
import { formatTurnTimestamp } from "./src/ui/tokens";
import {
  capSessionReferences,
  closeReferenceTab,
  createPlaceholderTab,
  fileTabId,
  openReferenceTab,
  PLACEHOLDER_TAB_ID,
  REFERENCE_CAP,
  shouldStackReference,
  subagentTabId,
  switchSessionWorkspace,
  type FileReferenceTab,
  type ReferenceColumnState,
  type SubagentReferenceTab,
} from "./src/workspace";

function makeFileTab(name: string): FileReferenceTab {
  return {
    kind: "file",
    id: fileTabId(`/repo/${name}`),
    title: name,
    path: `/repo/${name}`,
    machineId: "local",
    origin: "local",
    language: "typescript",
    savedContent: "// saved",
    content: "// saved",
    bytes: 8,
    isBinary: false,
  };
}

test("Workspace invariants I2-I4, subagent tabs, transient placeholder, cap 12, and stacking", () => {
  expect(shouldStackReference(0)).toBe(false);
  expect(shouldStackReference(1199)).toBe(true);
  expect(shouldStackReference(1200)).toBe(false);

  let state: ReferenceColumnState = { tabs: [], activeTabId: null };

  // Transient placeholder opens Reference Column
  state = openReferenceTab(state, createPlaceholderTab());
  expect(state.tabs.length).toBe(1);
  expect(state.activeTabId).toBe(PLACEHOLDER_TAB_ID);

  // Real file replaces transient placeholder automatically
  const a = makeFileTab("a.ts");
  const sub: SubagentReferenceTab = {
    kind: "subagent",
    id: subagentTabId("child-1"),
    title: "Codebase Researcher",
    sessionId: "child-1",
    vendor: "claude",
  };
  state = openReferenceTab(state, a);
  expect(state.tabs.map((t) => t.id)).toEqual([a.id]);
  state = openReferenceTab(state, sub);
  expect(state.tabs.map((t) => t.id)).toEqual([a.id, sub.id]);
  expect(state.activeTabId).toBe(sub.id);

  // I4: per-session memory preserves tabs & active tab across session switches
  const swap1 = switchSessionWorkspace({}, state, "s1", "s2");
  expect(swap1.nextState.tabs.length).toBe(0);
  expect(swap1.nextMemory.s1.tabs.map((t) => t.id)).toEqual([a.id, sub.id]);
  expect(swap1.nextMemory.s1.activeTabId).toBe(sub.id);

  const swap2 = switchSessionWorkspace(swap1.nextMemory, swap1.nextState, "s2", "s1");
  expect(swap2.nextState.tabs.map((t) => t.id)).toEqual([a.id, sub.id]);
  expect(swap2.nextState.activeTabId).toBe(sub.id);

  // I3: closing remaining tabs collapses Reference Column
  state = closeReferenceTab(swap2.nextState, sub.id);
  expect(state.activeTabId).toBe(a.id);
  state = closeReferenceTab(state, a.id);
  expect(state.tabs.length).toBe(0);
  expect(state.activeTabId).toBeNull();

  // Cap 12 drops oldest tabs and reports them
  const many = Array.from({ length: REFERENCE_CAP + 2 }, (_, i) => makeFileTab(`f${i}.ts`));
  const capped = capSessionReferences(many);
  expect(capped.kept.length).toBe(REFERENCE_CAP);
  expect(capped.dropped.map((t) => t.title)).toEqual(["f0.ts", "f1.ts"]);
});

test("parseFileTarget and extractToolFileTarget resolve file URLs, relative paths, and line numbers", () => {
  expect(parseFileTarget("file:///C:/workspace/kax/App.tsx#L42-L50")).toEqual({
    path: "C:/workspace/kax/App.tsx",
    line: 42,
  });
  expect(parseFileTarget("src/store.ts:88:4", "C:\\workspace\\kax\\nsh-client")).toEqual({
    path: "C:\\workspace\\kax\\nsh-client\\src\\store.ts",
    line: 88,
  });
  expect(parseFileTarget("https://nsh.dev")).toBeNull();

  expect(
    extractToolFileTarget(
      { name: "read_file", input: { file_path: "ext/kax-native/src/lib.rs", start_line: 15 } },
      "C:\\workspace\\kax\\nsh-client",
    ),
  ).toEqual({
    path: "C:\\workspace\\kax\\nsh-client\\ext\\kax-native\\src\\lib.rs",
    line: 15,
  });
});

test("transcript reducer coalesces streaming markdown, extracts tool file targets, tracks subagents & approvals", () => {
  let state = emptyTranscriptState();
  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-1",
    seq: 1,
    event: { kind: "user_message", data: { text: "Inspect src/lib.rs" } },
  });
  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-1",
    seq: 2,
    event: { kind: "assistant_text", data: { delta: "Opening " } },
  });
  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-1",
    seq: 3,
    event: { kind: "assistant_text", data: { delta: "`lib.rs`" } },
  });
  state = reduceSessionEvent(
    state,
    {
      type: "session.event",
      sessionId: "s-1",
      seq: 4,
      event: { kind: "tool_call", data: { name: "read_file", input: { path: "src/lib.rs", line: 12 } } },
    },
    "C:\\workspace\\kax\\nsh-client",
  );
  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-1",
    seq: 5,
    event: { kind: "subagent", data: { childSessionId: "sub-99", role: "Verifier", summary: "Running tests" } },
  });
  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-1",
    seq: 6,
    event: { kind: "permission_request", data: { requestId: "req-1", tool: "bash", command: "cargo test" } },
  });

  expect(state.entries.length).toBe(4);
  expect(state.entries[1].text).toBe("Opening `lib.rs`");
  expect(state.entries[2].filePath).toBe("C:\\workspace\\kax\\nsh-client\\src\\lib.rs");
  expect(state.entries[2].fileLine).toBe(12);
  expect(state.entries[3].kind).toBe("subagent");
  expect(state.entries[3].subagentSessionId).toBe("sub-99");
  expect(state.approvals.length).toBe(1);
});

test("Headless UI starts full-width, splits on Reference, collapses on close, and keeps clean Tauri sidebar hierarchy", async () => {
  const app = await open("./App.tsx", {
    platform: "windows",
    width: 1520,
    height: 900,
  });

  // Clean 3-row Tauri WorkspaceNav + PROJECTS eyebrow (no legacy 4-tab bar or utility footer)
  expect(app.texts()).toContain("New chat");
  expect(app.texts()).toContain("Machine settings");
  expect(app.texts()).toContain("Archived");
  expect(app.texts()).toContain("PROJECTS");
  expect(app.texts()).not.toContain("Reference beside your chat");

  await app.press("id:open-previewer-btn");
  expect(app.texts()).toContain("Reference beside your chat");

  await app.press(`id:ref-close-${PLACEHOLDER_TAB_ID}`);
  expect(app.texts()).not.toContain("Reference beside your chat");
});

test("LocalGit, RelayAccounts, and NativePlugins native modules return valid structured JSON", () => {
  const git = JSON.parse(LocalGit.status(".")) as {
    isRepo: boolean;
    branch: string;
  };
  expect(git.isRepo).toBe(true);
  expect(git.branch.length).toBeGreaterThan(0);

  const accounts = JSON.parse(RelayAccounts.listAccounts(null)) as unknown[];
  expect(Array.isArray(accounts)).toBe(true);

  const inventory = JSON.parse(NativePlugins.listInstalledPackages(null)) as {
    pluginsDir: string;
    daemonPackages: unknown[];
    nshPackages: unknown[];
  };
  expect(typeof inventory.pluginsDir).toBe("string");
  expect(Array.isArray(inventory.daemonPackages)).toBe(true);
  expect(Array.isArray(inventory.nshPackages)).toBe(true);
});

test("Phase 5 settings normalization, theme cycling, and approval notification routing", () => {
  expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
  expect(
    normalizeSettings({
      theme: "dark",
      themePreset: "quiet-editorial",
      editorFontSize: 99,
      sidebarWidth: 100,
      editorSoftWrap: true,
      defaultDiffLayout: "unified",
      notificationsEnabled: false,
      autoRegisterFolders: false,
      summaryCardDefaultOpen: false,
      railAutoHide: true,
    }),
  ).toEqual({
    theme: "dark",
    themePreset: "quiet-editorial",
    editorFontSize: 18,
    sidebarWidth: 220,
    editorSoftWrap: true,
    defaultDiffLayout: "unified",
    notificationsEnabled: false,
    autoRegisterFolders: false,
    summaryCardDefaultOpen: false,
    railAutoHide: true,
  });

  expect(nextThemePreference("system")).toBe("dark");
  expect(nextThemePreference("dark")).toBe("light");
  expect(nextThemePreference("light")).toBe("system");

  const nid = approvalNotificationId("sess-42", "req-99");
  expect(parseApprovalNotificationSessionId(nid)).toBe("sess-42");
  expect(parseApprovalNotificationSessionId("unrelated")).toBeNull();
});

test("1:1 Visual Parity pure helpers: ToolRun grouping, RunningPlan, Outputs, RoundNav, Search facets, and timestamps", () => {
  let state = emptyTranscriptState();
  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-vp",
    seq: 1,
    ts: "2026-12-12T10:15:00Z",
    event: { kind: "user_message", data: { text: "Refactor App.tsx" } },
  });
  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-vp",
    seq: 2,
    event: {
      kind: "plan",
      data: {
        steps: [
          { content: "Read App.tsx", status: "completed" },
          { content: "Update theme tokens", status: "in_progress" },
        ],
      },
    },
  });
  state = reduceSessionEvent(
    state,
    {
      type: "session.event",
      sessionId: "s-vp",
      seq: 3,
      event: { kind: "tool_call", data: { id: "c1", name: "read_file", input: { path: "App.tsx" } } },
    },
    "C:\\repo",
  );
  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-vp",
    seq: 4,
    event: { kind: "tool_result", data: { toolCallId: "c1", output: "ok" } },
  });
  state = reduceSessionEvent(
    state,
    {
      type: "session.event",
      sessionId: "s-vp",
      seq: 5,
      event: { kind: "tool_call", data: { id: "c2", name: "edit_file", input: { path: "App.tsx" } } },
    },
    "C:\\repo",
  );
  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-vp",
    seq: 6,
    event: { kind: "tool_result", data: { toolCallId: "c2", output: "edited" } },
  });

  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-vp",
    seq: 7,
    event: { kind: "status", data: { phase: "spawned" } },
  });
  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-vp",
    seq: 8,
    event: { kind: "status", data: { phase: "session_metadata" } },
  });
  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-vp",
    seq: 9,
    event: { kind: "status", data: { phase: "thinking" } },
  });
  expect(state.activity).toBe("Thinking...");
  // Orphan tool_result with an unmatched toolCallId must stay visible and clear activity
  state = reduceSessionEvent(state, {
    type: "session.event",
    sessionId: "s-vp",
    seq: 10,
    event: { kind: "tool_result", data: { toolCallId: "orphan-call-99", output: "orphan output" } },
  });

  expect(state.activity).toBeNull();
  expect(state.plan.length).toBe(2);
  expect(state.outputs.length).toBe(1);
  expect(state.outputs[0].operation).toBe("edited");
  // Internal status events must NOT appear in transcript entries
  expect(state.entries.some((e) => e.kind === "status")).toBe(false);

  const display = buildTranscriptDisplay(state);
  expect(display.rounds.length).toBe(1);
  expect(display.rounds[0].label).toBe("Refactor App.tsx");
  expect(display.roundDisplayIndices.length).toBe(1);
  expect(display.items[display.roundDisplayIndices[0]].kind).toBe("entry");
  // Orphan tool_result is preserved in display items
  expect(
    display.items.some((i) => i.kind === "entry" && i.entry.kind === "tool_result"),
  ).toBe(true);
  // Consecutive tool_calls fold into a single tool_run item
  const toolRuns = display.items.filter((i) => i.kind === "tool_run");
  expect(toolRuns.length).toBe(1);
  if (toolRuns[0].kind === "tool_run") {
    expect(toolRuns[0].calls.length).toBe(2);
    expect(describeToolCall(toolRuns[0].calls[0]).verb).toBe("Read");
    expect(describeToolCall(toolRuns[0].calls[1]).verb).toBe("Edited");
  }

  expect(parseSearchQuery("vendor:claude machine:local status:approval refactor auth")).toEqual({
    vendor: "claude",
    machine: "local",
    status: "approval",
    terms: ["refactor", "auth"],
  });

  const now = new Date(2026, 11, 12, 16, 0, 0).getTime();
  const todayIso = new Date(2026, 11, 12, 14, 32, 0).toISOString();
  const yestIso = new Date(2026, 11, 11, 9, 5, 0).toISOString();
  expect(formatTurnTimestamp(todayIso, now)).toBe("14:32");
  expect(formatTurnTimestamp(yestIso, now)).toBe("Yesterday 09:05");

  // Attachment staging preserves binary payloads & disambiguates duplicate basenames
  const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const b64 = bytesToBase64(pngHeader);
  const p1 = LocalDaemon.stageAttachment(null, "diagram.png", b64);
  const p2 = LocalDaemon.stageAttachment(null, "diagram.png", b64);
  expect(p1).not.toBe(p2);
  expect(p1.endsWith("diagram.png")).toBe(true);
  expect(
    foldAttachmentPaths("Check these", [
      { id: "1", name: "diagram.png", path: p1, bytes: 8 },
      { id: "2", name: "diagram.png", path: p2, bytes: 8 },
    ]),
  ).toBe(`Check these\n\n${p1}\n${p2}`);
  // Attachment-only message with empty text returns bare joined paths (matching Tauri Transcript.tsx:151)
  expect(
    foldAttachmentPaths("", [
      { id: "1", name: "diagram.png", path: p1, bytes: 8 },
      { id: "2", name: "diagram.png", path: p2, bytes: 8 },
    ]),
  ).toBe(`${p1}\n${p2}`);
});

test("1:1 Visual Parity Headless UI: Sidebar collapse, Workspace Pages, DraftPanel, dual-pane Settings & Machine dialogs", async () => {
  const app = await open("./App.tsx", {
    platform: "windows",
    width: 1440,
    height: 880,
  });

  // 1. Sidebar collapse & restore
  await app.press("id:sidebar-collapse-btn");
  await app.press("id:header-restore-sidebar-btn");

  // 2. Navigate Workspace Pages via Tauri entry points (Search button, Archived nav, + Projects)
  await app.press("id:sidebar-search-page-btn");
  expect(app.texts()).toContain("Search conversations");
  await app.press("id:search-facet-vendor:claude");
  await app.press("id:add-project-btn");
  expect(app.texts()).toContain("Projects");
  await app.press("id:nav-archived-btn");
  expect(app.texts()).toContain("Archived");
  await app.press("id:workspace-page-close-btn");

  // 2b. Centered Tauri DraftPanel ("What are we working on?") + real attachment picker
  app.onPick(() => [{ name: "architecture.md", data: new Uint8Array([35, 32, 75]) }]);
  await app.press("id:new-chat-btn");
  expect(app.texts()).toContain("What are we working on?");
  await app.press("id:draft-attach-btn");
  expect(app.texts()).toContain("architecture.md");

  // 2c. Notification Inbox popover from WorkspaceRail bell
  await app.press("id:rail-approvals-btn");
  expect(app.texts()).toContain("You're all caught up");
  await app.press("id:rail-approvals-btn");

  // 3. Rail Settings gear -> dual-pane SettingsModal (breadcrumb + palette swatches + About)
  await app.press("id:rail-settings-btn");
  expect(app.texts()).toContain("APPEARANCE");
  expect(app.texts()).toContain("Alaya Lab");
  await app.press("id:settings-preset-quiet-editorial");
  await app.press("id:settings-font-inc");
  expect(app.texts()).toContain("14px");
  await app.press("id:settings-nav-keybindings");
  expect(app.texts()).toContain("KEYBOARD SHORTCUTS");
  await app.press("id:settings-nav-about");
  expect(app.texts()).toContain("ABOUT KAX");
  await app.press("id:settings-reset-btn");
  await app.press("id:settings-close-btn");

  // 4. Dual-pane MachineSettingsDialog
  await app.press("id:nav-machine-settings-btn");
  expect(app.texts()).toContain("MACHINE IDENTITY");
  await app.press("id:machine-nav-daemon");
  expect(app.texts()).toContain("DAEMON ENGINE");
  await app.press("id:machine-nav-providers");
  expect(app.texts()).toContain("DETECTED AGENT PROVIDERS & MODELS");
  await app.press("id:machine-settings-close-btn");
});

test("connects to live local kaxd daemon, reads plugins, and opens/closes a PTY shell when daemon.lock exists", async () => {
  const summary = JSON.parse(LocalDaemon.readLockSummary(null)) as {
    found: boolean;
  };
  if (!summary.found) {
    return;
  }

  const client = new KaxClient();
  const seenTypes: string[] = [];
  client.onEvent((raw) => {
    try {
      const parsed = JSON.parse(raw) as { type?: string };
      if (parsed.type) seenTypes.push(parsed.type);
    } catch {
      // ignore
    }
  });

  const conn = JSON.parse(await client.connect(null, null)) as { connected: boolean };
  expect(conn.connected).toBe(true);

  const deadline = Date.now() + 3000;
  while (
    Date.now() < deadline &&
    (!seenTypes.includes("daemon.info.result") || !seenTypes.includes("machine.plugins.result"))
  ) {
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(seenTypes).toContain("daemon.info.result");
  expect(seenTypes).toContain("machine.plugins.result");

  const shellRaw = await client.openShell(null, 80, 24, null);
  const shell = JSON.parse(shellRaw) as { terminalId: string };
  expect(shell.terminalId.length).toBeGreaterThan(0);

  client.resizeShell(shell.terminalId, 90, 26);
  client.closeShell(shell.terminalId);

  await client.disconnect();
  expect(client.isConnected).toBe(false);
});

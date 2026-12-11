import { expect, open, test } from "nsh/test";
import { KaxClient, LocalDaemon, LocalGit, NativePlugins, RelayAccounts } from "kax-native";
import {
  approvalNotificationId,
  parseApprovalNotificationSessionId,
} from "./src/desktop";
import { extractToolFileTarget, parseFileTarget } from "./src/links";
import { DEFAULT_SETTINGS, nextThemePreference, normalizeSettings } from "./src/settings";
import { emptyTranscriptState, reduceSessionEvent } from "./src/transcript";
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

test("Headless UI starts full-width, splits on Reference, collapses on close, and navigates Fleet tab", async () => {
  const app = await open("./App.tsx", {
    platform: "windows",
    width: 1520,
    height: 900,
  });

  expect(app.texts()).toContain("Kax");
  expect(app.texts()).toContain("Split Reference");
  expect(app.texts()).not.toContain("Reference beside your chat");

  await app.press("id:open-previewer-btn");
  expect(app.texts()).toContain("Reference beside your chat");

  await app.press(`id:ref-close-${PLACEHOLDER_TAB_ID}`);
  expect(app.texts()).not.toContain("Reference beside your chat");

  // Navigate all 4 Sidebar tabs including Phase 4 Fleet tab
  await app.press("id:sidebar-tab-fleet");
  expect(app.texts()).toContain("E2E RELAY ACCOUNTS");
  await app.press("id:sidebar-tab-files");
  await app.press("id:sidebar-tab-git");
  await app.press("id:sidebar-tab-sessions");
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
    }),
  ).toEqual({
    theme: "dark",
    themePreset: "quiet-editorial",
    editorFontSize: 18,
    sidebarWidth: 220,
    editorSoftWrap: true,
    defaultDiffLayout: "unified",
    notificationsEnabled: false,
  });

  expect(nextThemePreference("system")).toBe("dark");
  expect(nextThemePreference("dark")).toBe("light");
  expect(nextThemePreference("light")).toBe("system");

  const nid = approvalNotificationId("sess-42", "req-99");
  expect(parseApprovalNotificationSessionId(nid)).toBe("sess-42");
  expect(parseApprovalNotificationSessionId("unrelated")).toBeNull();
});

test("Phase 5 & 6 Headless UI opens Command Palette, Settings, and Plugins dialogs", async () => {
  const app = await open("./App.tsx", {
    platform: "windows",
    width: 1520,
    height: 900,
  });

  // Command Palette opens, renders commands, and selecting "Open Settings" transitions into Settings
  await app.press("id:open-command-palette-btn");
  expect(app.texts()).toContain("↑↓ Navigate · Enter Run · Esc Close");
  expect(app.texts()).toContain("Open Settings");
  await app.press("Open Settings");

  // Settings dialog opens, updates font size, resets, and closes cleanly
  expect(app.texts()).toContain("APPEARANCE");
  expect(app.texts()).toContain("13px");
  await app.press("id:settings-font-inc");
  expect(app.texts()).toContain("14px");
  await app.press("id:settings-reset-btn");
  expect(app.texts()).toContain("13px");
  await app.press("id:settings-close-btn");

  // Plugins dialog opens and shows daemon roster + .nshpkg inventory sections
  await app.press("id:open-plugins-btn");
  expect(app.texts()).toContain("Plugins & Native Extensions");
  expect(app.texts()).toContain("NATIVE UI PACKAGES (.nshpkg) & LOCAL DISK INVENTORY");
  await app.press("id:plugins-close-btn");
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

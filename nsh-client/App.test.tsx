import { expect, open, test } from "nsh/test";
import { suggestionNavigation } from "./src/components/transcript/SlashMenu";
import { fileChecks, ignoredPaths, machineHomes } from "./src/fileChecks";
import { imageRows } from "./src/components/transcript/ChatMedia";
import { mediaPath, planVideos } from "./src/videoMentions";
import { allocateVideos } from "../packages/client/src/components/markdown/videoMentions";
import { createKaxStore, listedSessions } from "./src/store";
import { assetLibrary, assetsId, type AssetTab } from "./src/assetLibrary";
import { localFiling } from "./src/localFiling";
import { rewindState } from "./src/rewind";
import { sessionList } from "./src/sessionView";
import { memberRoster } from "./src/workspaceMembers";
import { workspaceInvites } from "./src/workspaceInvites";
import { workspaceArchives } from "./src/workspaceArchives";
import { machineGrants } from "./src/machineGrants";
import { discoveryLocked, resolveWorkspaceTrust } from "./src/workspaceTrust";
import { sharedProjectStore } from "./src/sharedProjects";
import { KaxClient, RelayFleetClient, LocalDaemon, LocalGit, NativePlugins, RelayAccounts } from "kax-native";
import { bytesToBase64, foldAttachmentPaths } from "./src/attachments";
import { parseSearchQuery } from "./src/components/pages/SearchPage";
import { describeToolCall } from "./src/components/transcript/ToolRun";
import { elapsedLabel } from "./src/components/transcript/RunningPlan";
import { shouldNotify } from "./src/notifications";
import { extractToolFileTarget, markdownTarget, parseFileTarget } from "./src/links";
import { DEFAULT_SETTINGS, nextThemePreference, normalizeSettings } from "./src/settings";
import { engineControl } from "./src/engine";
import { fileTarget } from "./src/components/pages/RemoteFolderPicker";
import { fenceClipboard } from "./src/components/transcript/FenceCopy";
import { machineEnrollment } from "./src/enrol";
import {
  buildTranscriptDisplay,
  emptyTranscriptState,
  reduceSessionEvent,
} from "./src/transcript";
import { railWheelDelta } from "./src/components/transcript/RoundNav";
import { formatTurnTimestamp } from "./src/locale";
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
  expect(swap2.nextMemory.s1).toBeUndefined();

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

// Layout checks start with Quick Setup already deferred. The first-run
// flow can reflow its steps as the live daemon reports available tools.
const setupDeferred={"kax.settings.v1":JSON.stringify({quickSetup:{version:1,state:"deferred"}})};
test("Headless UI starts full-width, splits on Reference, collapses on close, and keeps clean Tauri sidebar hierarchy", async () => {
  const app = await open("./App.tsx", {
    platform: "windows",
    width: 1520,
    height: 900,
    storage:setupDeferred,
  });

  await app.waitFor("id:rail-settings-btn");

  // Clean 3-row Tauri WorkspaceNav + PROJECTS eyebrow (no legacy 4-tab bar or utility footer)
  expect(app.texts()).toContain("New chat");
  expect(app.texts()).toContain("Machine settings");
  expect(app.texts()).toContain("Archived");
  expect(app.texts()).toContain("PROJECTS");
  expect(app.texts()).not.toContain("No file open");

  // The empty roster may have opened a draft before Quick setup released
  // the window. The split control belongs to the session header.
  await app.waitUntil(()=>!!app.layout("id:draft-close") || !!app.layout("id:open-previewer-btn"));
  if (app.layout("id:draft-close")) await app.press("id:draft-close");
  await app.waitFor("id:open-previewer-btn");
  await app.press("id:open-previewer-btn");
  expect(app.texts()).toContain("No file open");

  await app.press(`id:ref-close-${PLACEHOLDER_TAB_ID}`);
  expect(app.texts()).not.toContain("No file open");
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

test("machine enrollment suppresses stale, live and saved bindings and starts only a stopped local engine",async()=>{
  const calls:string[]=[];
  const engine=engineControl(async action=>{
    calls.push(action);
    return JSON.stringify({state:action==="start"?"running":"stopped",canStart:true,configuredBindings:[]});
  },async()=>{});
  const workspace={workspaceId:"w",name:"Studio",role:"owner" as const,projects:[],trustUnknown:false,
    pinnedPrivate:true,trustMode:"private" as const};
  const setup=machineEnrollment({engine,target:()=>({account:"a",url:"https://r",workspace,online:true,custom:false}),
    navigation:()=>0,add:async(a,u,w,trust)=>{calls.push([a,u,w,trust].join(" "));return "m";},
    refresh:async()=>{calls.push("refresh");},draft:id=>calls.push("draft:"+id)});
  expect(setup.visible()).toBe(false);
  const binding={bindingId:"b",relayUrl:"https://r/",machineId:"m"};
  const stopped={state:"stopped" as const,canStart:true,url:"",appBuild:null,appVersion:"2"};
  engine.status.set({...stopped,configuredBindings:[binding]});
  expect(setup.visible()).toBe(false);
  engine.status.set({...stopped,state:"running",configuredBindings:[],info:{pid:1,port:7878,
    stateDir:"",logFile:"",startedBy:"app",kaxVersion:"2",protocolVersion:"1",nodeVersion:"none",
    capabilities:[],bindings:[{...binding,workspaceId:"w"}]}});
  expect(setup.visible()).toBe(false);
  engine.status.set({...stopped,configuredBindings:[{...binding,workspaceId:"sibling"}]});
  engine.dismiss();
  expect(setup.visible()).toBe(true);
  await Promise.all([setup.add(),setup.add()]);
  expect(calls).toEqual(["a https://r w false","status","start","refresh","draft:m"]);
});

test("machine enrollment never steals navigation, restarts or opens a draft from settings",async()=>{
  let nav=0;
  const calls:string[]=[];
  const engine=engineControl(async action=>{
    calls.push(action);
    return JSON.stringify({state:"running",configuredBindings:[],info:{bindings:[]}});
  },async()=>{});
  await engine.poll();
  const workspace={workspaceId:"w",name:"Studio",role:"owner" as const,projects:[],trustUnknown:false,
    pinnedPrivate:false,trustMode:"trusted" as const};
  const setup=machineEnrollment({engine,target:()=>({account:"a",url:"https://r",workspace,online:true,custom:false}),
    navigation:()=>nav,add:async(_a,_u,_w,trust)=>{calls.push(String(trust));return "m";},
    refresh:async()=>{calls.push("refresh");},draft:id=>calls.push("draft:"+id)});
  await setup.add();
  setup.toggle();
  const pending=setup.add();
  nav++;
  await pending;
  await setup.add(false);
  expect(calls).toEqual(["status","true","status","refresh","true","status","refresh"]);
});

test("machine enrollment scopes trusted consent and keeps a refusal retryable",async()=>{
  const app=await open("./Enrol.fixture.tsx",{platform:"windows",width:720,height:780});
  await app.waitFor("id:enrol-consent");
  await app.press("id:enrol-consent");
  await app.press("id:enrol-add");
  await app.waitUntil(()=>app.texts().some(t=>t.includes("Attempt 1")));
  await app.press("id:enrol-add");
  await app.waitUntil(()=>app.texts().some(t=>t.includes("Attempt 2")));
  await app.press("id:switch");
  expect(app.texts().some(t=>t.includes("Attempt"))).toBe(false);
  expect(app.enabled("id:enrol-add")).toBe(false);
  await app.press("id:offline");
  expect(app.texts()).toContain("Unavailable while the relay network is disconnected");
});

test("engine notices show the restart cost before action, cancel safely and dismiss the stopped episode",async()=>{
  const app=await open("./Engine.fixture.tsx",{platform:"windows",width:720,height:780});
  await app.waitFor("id:engine-action");
  await app.press("id:engine-action");
  expect(app.texts().some(t=>t.startsWith("3 running sessions"))).toBe(true);
  await app.press("id:engine-cancel");
  expect(app.texts()).toContain("Restart engine");
  await app.press("id:engine-action");
  await app.press("id:engine-action");
  await app.waitUntil(()=>!app.layout("id:engine-notice"));
  await app.press("id:stopped");
  expect(app.texts()).toContain("Start engine");
  await app.press("id:engine-dismiss");
  expect(app.layout("id:engine-notice")).toBeNull();
});

test("engine boot starts once after an eligible failure, follows another startup and respects changed addresses",async()=>{
  for (const state of ["stopped","starting","failed","custom","running"]) {
    const calls:string[]=[];
    let current=state==="custom"?"stopped":state;
    let local=true;
    const engine=engineControl(async action=>{
      calls.push(action);
      if (action==="start") current="starting";
      if (state==="custom") local=false;
      return JSON.stringify({state:current,canStart:true,appVersion:"dev"});
    },async()=>{calls.push("connect");});
    await engine.boot(()=>local);
    current="running";
    await engine.poll();
    current="stopped";
    await engine.poll();
    await engine.boot(()=>true);
    expect(calls.filter(x=>x!=="status")).toEqual(state==="stopped"?["start","connect"]:state==="starting"?["connect"]:[]);
  }
});

test("engine boot keeps actions hidden while checking eligibility and clears start errors on recovery",async()=>{
  let state="stopped";
  const engine=engineControl(async action=>{
    if (action==="start") throw new Error("Start refused");
    return JSON.stringify({state,canStart:true});
  },async()=>{});
  const boot=engine.boot(()=>true);
  expect(engine.checking()).toBe(true);
  await boot;
  expect(engine.checking()).toBe(false);
  expect(engine.failure()).toBe("Start refused");
  state="running";
  await engine.poll();
  expect(engine.failure()).toBe("");
});

test("engine boot panel keeps startup free of retry actions and limits recovery to the local workspace",async()=>{
  const app=await open("./Engine.fixture.tsx",{platform:"windows",width:1024,height:720});
  await app.press("id:starting");
  expect(app.texts()).toContain("Starting the engine");
  expect(app.layout("id:window-close-btn")?.width).toBe(46);
  expect(app.texts()).toContain("ws://127.0.0.1:8012");
  expect(app.layout("id:engine-notice")).toBeNull();
  expect(app.layout("id:engine-retry")).toBeNull();
  await app.press("id:stopped");
  expect(app.texts()).toContain("No daemon reachable");
  expect(app.texts()).toContain("Start engine");
  await app.press("id:conflict");
  expect(app.texts()).toContain("Port already in use");
  expect(app.texts()).not.toContain("Start engine");
  await app.press("id:remote");
  expect(app.layout("id:engine-retry")).toBeNull();
  await app.press("id:local");
  await app.press("id:engine-retry");
  expect(app.layout("id:engine-retry")).toBeNull();
  expect(app.texts()).toContain("Reconnected");
});

test("daemon settings distinguish a saved mirror preference from a running engine and restart to apply",async()=>{
  const app=await open("./Engine.fixture.tsx",{platform:"windows",width:1100,height:870});
  await app.press("id:controls");
  expect(app.texts()).toContain("kaxd 1 · protocol 0.1.2");
  await app.press("id:daemon-log");
  await app.waitUntil(()=>app.texts().includes("Daemon is ready"));
  await app.press("id:daemon-log");
  await app.press("id:daemon-mirror");
  await app.waitUntil(()=>app.texts().some(x=>x.startsWith("Saved as off.")));
  await app.press("id:daemon-restart");
  expect(app.texts().some(x=>x.startsWith("3 running sessions"))).toBe(true);
  await app.press("id:daemon-confirm");
  await app.waitUntil(()=>app.texts().includes("Off. Only sessions KAX started appear here."));
  await app.press("id:daemon-mirror");
  await app.waitUntil(()=>app.texts().some(x=>x.startsWith("Saved. This daemon is not mirroring")));
  await app.press("id:daemon-stop");
  await app.press("id:daemon-confirm");
  await app.waitFor("id:daemon-start");
  expect(app.texts().some(x=>x.startsWith("On. The next daemon"))).toBe(true);
});

test("daemon settings keep mirror changes when a concurrent probe reports another session",async()=>{
  let release!:()=>void;
  const probe=new Promise<void>(resolve=>{release=resolve;});
  const engine=engineControl(async action=>{
    if(action==="status") {
      await probe;
      return JSON.stringify({state:"running",receipt:"another-count",mirrorEnabled:true});
    }
    return JSON.stringify({enabled:action!=="mirror-off"});
  },async()=>{});
  const polling=engine.poll();
  const saving=engine.setMirror(false);
  release();
  await Promise.all([polling,saving]);
  expect(engine.status()?.mirrorEnabled).toBe(false);
});

test("daemon settings revalidate consent if running chat count changes and never reconnect on stop",async()=>{
  let receipt="one", state="running", connects=0;
  const actions:string[]=[];
  const engine=engineControl(async(action,token)=>{
    if (action!=="status") {
      actions.push(action+":"+token);
      if (action==="stop") state="stopped";
    }
    return JSON.stringify({state,receipt:state==="running"?receipt:undefined,appVersion:"1",canStart:true,
      info:state==="running"?{kaxVersion:"1",nonce:"boot",activeSessions:receipt==="one"?1:2}:undefined});
  },async()=>{connects++;});
  await engine.poll();
  expect(engine.notice()).toBeNull();
  await engine.manage("stop");
  receipt="two";
  await engine.poll();
  expect(engine.pending()).toBeNull();
  await engine.manage("stop");
  expect(actions.length).toBe(0);
  await engine.manage("stop");
  expect(actions).toEqual(["stop:two"]);
  expect(connects).toBe(0);
});

test("engine notices reset after recovery, wait for a successful start and reattach once",async()=>{
  let state="stopped";
  let connects=0;
  const engine=engineControl(async action=>{
    if (action==="start") state="starting";
    return JSON.stringify({state,canStart:true,appVersion:"dev",appBuild:null});
  },async()=>{connects++;});
  await engine.poll();
  engine.dismiss();
  await engine.poll();
  expect(engine.visible()).toBe(false);
  state="running";
  await engine.poll();
  state="stopped";
  await engine.poll();
  expect(engine.visible()).toBe(true);
  await engine.perform();
  expect(engine.notice()?.title).toBe("Starting…");
  expect(connects).toBe(0);
  state="running";
  await engine.poll();
  await engine.poll();
  expect(connects).toBe(1);
});

test("engine notices prioritize versions, renew on boot and reject a stale confirmation",async()=>{
  const calls:string[]=[];
  const reply={appVersion:"2",appBuild:{commit:"new",committedAt:"2026-01-02"},receipt:"initial",state:"running",
    info:{nonce:"boot",kaxVersion:"1",activeSessions:0,build:{commit:"old",committedAt:"2026-01-01"}}};
  const engine=engineControl(async action=>{calls.push(action);return JSON.stringify(reply);},async()=>{});
  await engine.poll();
  expect(engine.notice()?.title.includes("doesn't match")).toBe(true);
  await engine.perform();
  expect(engine.confirm()).toBe(true);
  reply.receipt="new-count";
  reply.info.activeSessions=1;
  await engine.poll();
  expect(engine.confirm()).toBe(false);
  engine.dismiss();
  reply.info.kaxVersion="2";
  await engine.poll();
  expect(engine.visible()).toBe(false);
  reply.info.nonce="replacement";
  await engine.poll();
  expect(engine.visible()).toBe(true);
  expect(engine.notice()?.title.includes("older")).toBe(true);
  expect(calls.every(action=>action==="status")).toBe(true);
});

test("Phase 5 settings normalization, theme cycling, and notification migration", () => {
  expect(normalizeSettings({autoInstallUpdates:true}).autoInstallUpdates).toBe(true);
  expect(normalizeSettings(JSON.parse('{"autoInstallUpdates":"true"}')).autoInstallUpdates).toBe(false);
  expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
  expect(normalizeSettings({locale:"ja"}).locale).toBe("ja");
  expect(normalizeSettings(JSON.parse('{"replyLanguage":"unsupported"}')).replyLanguage).toBe("off");
  expect(normalizeSettings(JSON.parse('{"locale":"unsupported"}')).locale).toBe("system");
  const queries=Array.from({length:12},(_,i)=>"from:me "+i);
  expect(normalizeSettings({recentSearches:["  "," from:me 0 ",...queries]}).recentSearches).toEqual(queries.slice(0,10));
  expect(normalizeSettings({stallMinutes:0}).stallMinutes).toBe(0);
  expect(normalizeSettings({stallMinutes:-5}).stallMinutes).toBe(10);
  expect(
    normalizeSettings({
      theme: "dark",
      themePreset: "quiet-editorial",
      hiddenModels: {lab:{claude:["default","custom","custom"]}},
      hiddenModelSources: {claude:["upstream"]},
      editorFontSize: 99,
      sidebarWidth: 100,
      editorSoftWrap: true,
      defaultDiffLayout: "unified",
      pinnedPlugins:{'["east", "plugin:editor"]':true,invalid:true},
      notificationsEnabled: false,
      autoRegisterFolders: false,
      summaryCardDefaultOpen: false,
      railAutoHide: true,
    }),
  ).toEqual({
    quickSetup:{version:1,state:"legacy"},
    keybindings:DEFAULT_SETTINGS.keybindings,
    locale:"system",
    replyLanguage:"off",
    localDisplayName:"Kax Native Shell",
    theme: "dark",
    themePreset: "quiet-editorial",
    editorFontSize: 18,
    sidebarWidth: 240,
    recentSearches: [],
    editorSoftWrap: true,
    defaultDiffLayout: "unified",
    notificationMode:"off",
    logLevel:"info",
    fonts:{display:"Geologica",body:"Geologica",mono:"JetBrains Mono"},
    notifyBackgroundTasks:true,
    autoRegisterFolders: false,
    autoRegisterChosen: false,
    stallMinutes:10,
    autoRegisteredFolders: [],
    summaryCard: {wide:true,narrow:false},
    summaryFolds: {},
    effortByVendor: {},
    hiddenModels: {lab:{claude:["custom"]}},
    hiddenModelSources: {claude:["upstream"]},
    summaryAgents: {},
    railAutoHide: true,
    pinnedSessions: [],
    pinnedProjects: [],
    collapsedProjects: {},
    pinnedPlugins:{'["east","plugin:editor"]':true},
    pluginWidgets:{},
    hideProjectsWithoutLocalFolder: false,
    pluginConfirmationsOff: false,
    turnLockExperiment: false,
    remoteFeaturesExperiment: false,
    autoInstallUpdates: false,
    projectNames: {},
    lastChatLocations: {},
    selectionMemory: {machines:{},projects:{},sessions:{}},
    showAutomatedSessions: false,
    machineSessionViews: {},
  });

  expect(nextThemePreference("system")).toBe("dark");
  expect(nextThemePreference("dark")).toBe("light");
  expect(nextThemePreference("light")).toBe("system");

  expect(normalizeSettings({notificationsEnabled:true}).notificationMode).toBe("background");
  expect(normalizeSettings({notificationMode:"always",notificationsEnabled:false}).notificationMode).toBe("always");
  expect(normalizeSettings({notifyBackgroundTasks:false}).notifyBackgroundTasks).toBe(false);
  const front={focused:true,visible:true,minimized:false};
  expect(shouldNotify(true,front)).toBe(false);
  expect(shouldNotify(false,front)).toBe(true);
  expect(shouldNotify(true,{...front,focused:false})).toBe(true);
  expect(shouldNotify(true,{...front,minimized:true})).toBe(true);
});

test("reply reveal skips session replay and reduced motion and keeps the complete answer laid out",async()=>{
  for(const reducedMotion of [false,true]){
    const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1040,height:1100,reducedMotion});
    await app.press("id:replay-reply");
    await app.waitFor("text:Saved results.");
    expect(app.layout("id:reply-reveal")).toBeNull();
    await app.press("id:live-reply");
    await app.waitFor("text:Ready to review.");
    expect(!!app.layout("id:reply-reveal")).toBe(!reducedMotion);
    await app.press("id:append-reply");
    await app.waitFor("text:Ready to review. More details.");
    expect(app.layout("id:reply-reveal")).toBeNull();
    await app.press("id:live-reply");
    await app.waitFor("text:Ready to review.");
    const end=app.layout("text:Ready to review.")!;
    await app.wait(900);
    expect(app.layout("id:reply-reveal")).toBeNull();
    expect(app.layout("text:Ready to review.")!.height).toBe(end.height);
    await app.press("id:append-reply");
    await app.waitFor("text:Ready to review. More details.");
    expect(app.layout("id:reply-reveal")).toBeNull();
  }
});

test("live reasoning stays in activity without breaking tool groups or returning in replay",()=>{
  const session={sessionId:"live",machineId:"local",vendor:"codex",cwd:"/repo",state:"alive",lastSeq:0};
  let state=emptyTranscriptState();
  function send(kind:string,data:Record<string,unknown>) {
    state=reduceSessionEvent(state,{type:"session.event",sessionId:"live",seq:++session.lastSeq,
      ts:new Date(1770000000000+session.lastSeq*1000).toISOString(),event:{kind,data}});
  }
  send("user_message",{text:"Check both files"});
  send("state_update",{state:"running"});
  send("tool_call",{id:"one",name:"Read",input:{path:"one"}});
  send("tool_result",{id:"one",output:"ok"});
  send("agent_thought_chunk",{text:"Checking "});
  send("agent_thought_chunk",{text:"another file"});
  const live=buildTranscriptDisplay(state,{has:()=>true},session);
  expect(live.activity.kind==="running" && live.activity.thought).toBe("Checking another file");
  expect(live.items.map(item=>item.kind)).toEqual(["entry","response","tool_run","activity"]);
  send("tool_call",{id:"two",name:"Read",input:{path:"two"}});
  const reading=buildTranscriptDisplay(state,{has:()=>true},session).activity;
  expect(reading.kind==="running" && reading.thought===undefined).toBe(true);
  send("tool_result",{id:"two",output:"ok"});
  send("assistant_text",{text:"Both files passed."});
  send("state_update",{state:"idle"});
  const replay=buildTranscriptDisplay(state,{has:()=>true},session);
  expect(replay.items.map(item=>item.kind)).toEqual(["entry","response","tool_run","entry"]);
  expect(replay.items.find(item=>item.kind==="tool_run")?.calls.length).toBe(2);
  expect(replay.rounds[0]?.answer).toBe("Both files passed.");

  send("user_message",{text:"Check again"});
  send("state_update",{state:"running"});
  send("assistant_text",{delta:"Checking."});
  send("agent_thought_chunk",{text:"Reviewing"});
  send("agent_thought_chunk",{completed:true});
  send("assistant_text",{delta:"Still "});
  send("assistant_text",{delta:"passing."});
  expect(state.entries.slice(-2).map(e=>e.text)).toEqual(["Checking.","Still passing."]);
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
  expect(formatTurnTimestamp(todayIso,"zh-CN",false,now)).toBe("14:32");
  expect(formatTurnTimestamp(yestIso,"ja",false,now)).toBe("昨日 9:05");
  expect(formatTurnTimestamp(yestIso,"zh-CN",true,now)).toBe("12月11日 09:05");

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

test("tool rows classify vendor commands, MCP and titled JavaScript without substring guesses", () => {
  const call = { id: "a", seq: 1, kind: "tool_call" as const, ts: "", text: "{}" };
  expect(describeToolCall({ ...call, toolName: "mcp__git__read" }).verb).toBe("Called");
  expect(describeToolCall({ ...call, toolName: "js", text: '{"title":"Inspecting layout"}' }).title).toBe("Inspecting layout");
  expect(describeToolCall({ ...call, toolName: "exec_command", text: '{"cmd":"git diff"}' }).command).toBe("git diff");
});

test("session mode badge distinguishes a missing CLI from an existing terminal binding", async () => {
  const app = await open("./ToolRun.fixture.tsx", {platform:"windows",width:870,height:900});
  await app.press("id:missing-cli");
  await app.press("id:session-mode-badge");
  expect(app.texts()).toContain("Why this one");
  expect(app.texts().some(t=>t.includes("The configured command is missing."))).toBe(true);
  await app.press("id:session-mode-badge");
  await app.press("id:adapter");
  await app.press("id:session-mode-badge");
  expect(app.texts().includes("Why this one")).toBe(false);
  expect(app.texts().some(t=>t.includes("Token-by-token chat"))).toBe(true);
  await app.press("id:session-mode-badge");
  await app.press("id:pty");
  expect(app.texts()).toContain("Terminal + chat");
  await app.press("id:session-mode-badge");
  expect(app.texts().some(t=>t.includes("Chat and Terminal are both available"))).toBe(true);
  expect(app.texts().includes("Why this one")).toBe(false);
});

test("session mode opens in the current language, stays in narrow windows and returns focus on Escape",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:440,height:950});
  await app.press("id:running-long");
  await app.press("id:missing-cli");
  await app.press("id:session-mode-badge");
  expect(app.texts()).toContain("\u3053\u306e\u65b9\u5f0f\u3092\u4f7f\u3046\u7406\u7531");
  const panel=app.layout("id:session-mode-panel")!;
  expect(panel.x).toBeGreaterThanOrEqual(0);
  expect(panel.x+panel.width).toBeLessThanOrEqual(440);
  expect(panel.width).toBeGreaterThan(0);
  expect(panel.height).toBeGreaterThan(0);
  expect(panel.y).toBeGreaterThanOrEqual(0);
  expect(panel.y+panel.height).toBeLessThanOrEqual(950);
  await app.keyboard.press("escape");
  expect(app.layout("id:session-mode-panel")).toBeNull();
  await app.keyboard.press("enter");
  expect(app.layout("id:session-mode-panel")).not.toBeNull();
});

test("waiting agents show latest reports, hide ambient work and leave when all finish", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform:"windows",width:950,height:900 });
  await app.press("id:workers");
  expect(app.texts()).toContain("Waiting for 1 background agent to finish");
  expect(app.texts().includes("Run suite")).toBe(false);
  expect(app.accessibility("id:waiting-agents")?.expanded).toBe(false);
  await app.press("id:waiting-agents");
  expect(app.texts()).toContain("Run suite");
  expect(app.texts()).toContain("Read files");
  expect(app.texts()).toContain("203 tokens");
  expect(app.accessibility("id:waiting-agents")?.expanded).toBe(true);
  expect(app.texts()).toContain("completed");
  expect(app.texts().includes("Ambient")).toBe(false);
  expect(app.layout("id:stop-agent-tester")).toBeNull();
  await app.press("id:running-long");
  expect(app.texts()).toContain("1 バックグラウンドエージェントの完了待ち");
  expect(app.texts()).toContain("203トークン");
  await app.press("id:finish-worker");
  expect(app.layout("id:waiting-agents")).toBeNull();
});

test("composer context hides stale readings and reopens a dismissed hint after ten points", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 1000, height: 900 });
  const hint = () => app.texts().some(t=>t.includes("of the model's context"));
  expect(hint()).toBe(false);
  await app.press("id:usage-60");
  expect(app.texts()).toContain("60% · 60K / 100K");
  expect(hint()).toBe(true);
  await app.press("id:dismiss-context");
  await app.press("id:usage-65");
  expect(hint()).toBe(false);
  await app.press("id:usage-70");
  expect(hint()).toBe(true);
  await app.press("id:compact");
  expect(hint()).toBe(false);
  expect(app.texts().includes("70% · 70K / 100K")).toBe(false);
});

test("turn edits wait for completion and switch from that turn to all applied changes", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 1000, height: 1300 });
  await app.press("id:edit");
  await app.press("id:apply-edit");
  await app.press("id:patch");
  expect(app.texts().includes("Edited 2 files")).toBe(false);
  await app.press("id:settle");
  expect(app.texts()).toContain("Edited 2 files");
  await app.press("id:turn-review-patch");
  expect(app.texts()).toContain("Last turn");
  expect(app.texts()).toContain("second line");
  expect(app.texts().includes("const title = 'New';")).toBe(false);
  await app.press("id:review-scope");
  await app.press("id:review-turns");
  expect(app.texts()).toContain("Turn 1");
  await app.press("id:review-turn-edit");
  expect(app.texts()).toContain("Turn 1");
  expect(app.texts().includes("second line")).toBe(false);
  await app.press("id:review-scope");
  await app.press("id:review-last");
  expect(app.texts()).toContain("second line");
  await app.press("id:review-scope");
  await app.press("id:review-turns");
  await app.press("id:review-session");
  expect(app.texts()).toContain("Whole session");
  expect(app.texts()).toContain("const title = 'New';");
  expect(app.texts()).toContain("second line");
});

test("turn edits and an open Review follow language changes without losing the selected file", async () => {
  const app = await open("./ToolRun.fixture.tsx", {platform:"windows",width:1100,height:1100});
  await app.press("id:many");
  await app.press("id:turn-more-many");
  await app.press("id:bound-default");
  for(const label of ["已修改 4 个文件","显示更少文件","d.ts","查看更改"]) expect(app.texts()).toContain(label);
  await app.press("id:turn-outside-many");
  await app.press("id:turn-file-many-/tmp/scratch.ts");
  expect(app.texts()).toContain("上一轮");
  expect(app.texts()).toContain("新文件");
  await app.press("id:running-long");
  expect(app.texts()).toContain("最後のターン");
  expect(app.texts()).toContain("変更");
  expect(app.texts()).toContain("新規ファイル");
  expect(app.texts().indexOf("scratch code") > app.texts().indexOf("workspace code")).toBe(true);
  await app.press("id:review-scope");
  await app.press("id:review-turns");
  expect(app.texts()).toContain("セッション全体");
});

test("turn edits keep sibling files in the session repository and fold only outside paths",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:1100});
  await app.press("id:nested-edits");
  expect(app.layout("id:turn-file-nested-/repo/package.json")).not.toBeNull();
  expect(app.layout("id:turn-file-nested-/tmp/example.ts")).toBeNull();
  await app.press("id:turn-outside-nested");
  expect(app.layout("id:turn-file-nested-/tmp/example.ts")).not.toBeNull();
});

test("turn edits expose the actual linked branch and its directory on hover",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:1100});
  await app.press("id:checkout-edits");
  await app.hover("id:checkout-title-trees-/linked");
  expect(app.texts()).toContain("FixTests");
  await app.hover("text:FixTests");
  await app.waitFor("text:/linked");
});

test("turn edits fold VCS ignored directories and files but retain dotfiles and similar paths",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:1100});
  await app.press("id:ignored-edits");
  await app.waitFor("id:turn-outside-build");
  expect(app.layout("id:turn-file-build-.github/check.yml")).not.toBeNull();
  expect(app.layout("id:turn-file-build-dist2/widget.ts")).not.toBeNull();
  expect(app.layout("id:turn-file-build-dist/app.js")).toBeNull();
  await app.press("id:turn-outside-build");
  expect(app.layout("id:turn-file-build-dist/app.js")).not.toBeNull();
  expect(app.layout("id:turn-file-build-build.log")).not.toBeNull();
  expect(app.texts().filter(text=>text==="ignored").length).toBe(2);
});

test("Review clears old commits while loading history for a changed checkout",async()=>{
  const app=await open("./GitSession.fixture.tsx",{platform:"windows",width:1280,height:950});
  await app.press("id:switch");
  await app.press("id:review");
  await app.press("id:review-scope");
  await app.press("id:review-commits");
  await app.waitFor("text:Commit row");
  await app.keyboard.press("escape");
  await app.keyboard.press("escape");
  await app.press("id:move-checkout");
  await app.press("id:review-scope");
  await app.press("id:review-commits");
  await app.waitFor("text:Reading git…");
  expect(app.texts().includes("Commit row")).toBe(false);
  expect(app.texts().includes("No commits to show")).toBe(false);
});

test("Review selects Git scopes, ignores a late diff and compares searched branches",async()=>{
  const app=await open("./GitSession.fixture.tsx",{platform:"windows",width:1280,height:950});
  await app.press("id:switch");
  await app.press("id:review");
  await app.press("id:review-scope");
  await app.waitUntil(()=>app.enabled("id:review-unstaged"));
  await app.press("id:review-unstaged");
  await app.press("id:review-scope");
  await app.waitUntil(()=>app.enabled("id:review-staged"));
  await app.press("id:review-staged");
  await app.waitFor("text:staged:workspace");
  await app.press("id:late");
  expect(app.texts()).toContain("staged:workspace");
  expect(app.texts().includes("unstaged:workspace")).toBe(false);
  await app.press("id:review-scope");
  await app.press("id:review-commits");
  await app.waitFor("text:Commit row");
  await app.hover("text:Commit row");
  await app.waitUntil(()=>app.texts().filter(t=>t==="Commit row").length===2);
  await app.hover("id:review-date-"+"a".repeat(40));
  await app.waitFor("text:2026-08-01T00:00:00Z");
  await app.press("id:review-commit-"+"a".repeat(40));
  await app.waitFor("text:saved line");
  expect(app.texts()).toContain("Only part of this diff is shown.");
  await app.press("id:review-scope");
  await app.waitUntil(()=>app.enabled("id:review-branch"));
  await app.press("id:review-branch");
  await app.waitFor("text:branch:refs/heads/main:HEAD");
  await app.press("id:review-head");
  await app.type("id:branch-query","SeCon");
  await app.press("id:branch-refs/heads/secondary");
  await app.waitFor("text:branch:refs/heads/main:refs/heads/secondary");
  await app.press("id:previous-chat");
  expect(app.texts().includes("branch:refs/heads/main:refs/heads/secondary")).toBe(false);
});

test("Review opens a later file in place, keeps the toolbar fixed and folds just that file",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:920,height:1000});
  await app.press("id:long-files");
  await app.press("id:turn-file-long-files-second.ts");
  await app.waitFor("text:second file content");
  const y=()=>app.layout("text:second file content")!.y;
  expect(app.texts().indexOf("const n0 = 0;") < app.texts().indexOf("second file content")).toBe(true);
  await app.waitUntil(()=>y()>0 && y()<1000);
  const list=app.layout("id:review-files")!;
  expect(Math.abs(app.layout("id:review-file-second.ts")!.y-list.y)<2).toBe(true);
  const toolbar=app.layout("id:review-scope")!.y;
  await app.press("id:review-file-second.ts");
  expect(app.accessibility("id:review-file-second.ts")?.expanded).toBe(false);
  expect(app.layout("text:second file content")).toBeNull();
  expect(app.layout("text:const n0 = 0;")).not.toBeNull();
  await app.press("id:review-file-second.ts");
  expect(app.layout("id:review-scope")!.y).toBe(toolbar);
  await app.scroll("id:review-files",-1000);
  expect(y()>1000).toBe(true);
});

test("Review keeps rename details on rewritten files and reveals the full old path on hover",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:730,height:1100});
  await app.press("id:rewrite-move");
  await app.press("id:turn-review-rewrite");
  const from="renamed from previously/under/a/very/long/directory/name/original.ts";
  expect(app.texts()).toContain("rewritten; earlier contents not reported");
  expect(app.texts()).toContain(from);
  expect(app.layout("text:"+from)!.width<=160).toBe(true);
  await app.hover("text:"+from);
  await app.waitUntil(()=>app.texts().filter(t=>t===from).length===2);
});

test("Review pages a generated file, keeps literal code and announces the changed side",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:920,height:1100});
  await app.press("id:large-diff");
  await app.press("id:turn-review-large");
  const last='const source400 = "<tag>&";';
  expect(app.texts()).toContain('const source399 = "<tag>&";');
  expect(app.texts().includes(last)).toBe(false);
  await app.press("text:Show 1 more line");
  expect(app.texts()).toContain(last);
  expect(app.texts()).toContain("  <raw>&");
  expect(app.texts().includes("Show 1 more line")).toBe(false);
  expect(app.accessibility("label:Added: "+last)?.label).toBe("Added: "+last);
});

test("wide diffs keep code on one line and scroll without moving the file header", async () => {
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:850,height:1050});
  await app.press("id:wide");
  await app.press("id:turn-review-wide");
  const code=()=>app.layout("text:export {values};")!;
  const header=()=>app.layout("text:wide.ts")!;
  expect(app.layout("text:const values = ["+"100, ".repeat(60)+"200];")!.height).toBe(code().height);
  const before=[code().x,header().x];
  await app.scroll("id:diff-wide.ts",160);
  expect(code().x < before[0]).toBe(true);
  expect(header().x).toBe(before[1]);
});

test("turn edits separate scratch files and expand the fourth workspace file", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 1000, height: 1100 });
  await app.press("id:many");
  expect(app.texts()).toContain("Edited 4 files");
  expect(app.texts().includes("d.ts")).toBe(false);
  await app.press("id:turn-more-many");
  expect(app.texts()).toContain("d.ts");
  expect(app.texts().includes("/tmp/scratch.ts")).toBe(false);
  await app.press("id:turn-outside-many");
  expect(app.texts()).toContain("/tmp/scratch.ts");
  expect(app.texts()).toContain("temp");
  await app.press("id:turn-file-many-/tmp/scratch.ts");
  const files=app.layout("id:review-files")!;
  const scratch=app.layout("text:scratch code")!;
  expect(app.texts().lastIndexOf("workspace code") < app.texts().indexOf("scratch code")).toBe(true);
  expect(scratch.y>=files.y && scratch.y+scratch.height<=files.y+files.height).toBe(true);
});

test("edit tools show a proposed diff and preserve its disclosure when refused", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1050,height:950});
  await app.press("id:edit");
  await app.press("id:tool-toggle-tc-3");
  expect(app.texts()).toContain("This call has not finished, so these edits may not have been applied yet.");
  expect(app.texts()).toContain("const title = 'Old';");
  expect(app.texts()).toContain("const title = 'New';");
  expect(app.texts().some(t=>t.includes("old_string"))).toBe(false);
  await app.press("id:refuse-edit");
  expect(app.texts()).toContain("This call failed or was refused, so none of these edits were applied.");
  expect(app.texts()).toContain("Rejected");
});

test("edit tools show counts and open the applied call in Review after a reused wire id", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1050,height:950});
  await app.press("id:edit");
  await app.press("id:refuse-edit");
  await app.press("id:edit");
  await app.press("id:apply-edit");
  expect(app.texts()).toContain("+1");
  expect(app.texts()).toContain("−1");
  await app.press("id:tool-review-tc-6");
  expect(app.texts()).toContain("One tool call");
  expect(app.texts()).toContain("const title = 'New';");
  expect(app.texts().includes("This call failed or was refused, so none of these edits were applied.")).toBe(false);
});

test("edit tools show revealed context through unrelated session updates", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 1050, height: 950 });
  await app.press("id:context");
  await app.press("id:tool-review-tc-3");
  expect(app.texts().includes("first context")).toBe(false);
  await app.press("id:diff-fold-f0");
  expect(app.texts()).toContain("first context");
  await app.press("id:plan");
  expect(app.texts()).toContain("first context");
});

test("edit tools show a refusal in an already open Review", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 1050, height: 950 });
  await app.press("id:edit");
  await app.press("id:tool-review-tc-3");
  expect(app.texts()).toContain("This call has not finished, so these edits may not have been applied yet.");
  await app.press("id:refuse-edit");
  expect(app.texts()).toContain("This call failed or was refused, so none of these edits were applied.");
});

test("edit tools show independent files and focus the selected patch in Review", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 1050, height: 950 });
  await app.press("id:patch");
  await app.press("id:settle");
  expect(app.texts()).toContain("Created 2 files");
  await app.press("id:tool-run-toggle-tc-3");
  expect(app.texts()).toContain("Created");
  expect(app.texts()).toContain("one.ts");
  expect(app.texts()).toContain("two.ts");
  expect(app.texts()).toContain("−0");
  await app.press("id:tool-toggle-tc-3-1");
  expect(app.accessibility("id:tool-toggle-tc-3-1")?.expanded).toBe(true);
  expect(app.accessibility("id:tool-toggle-tc-3")?.expanded).toBe(false);
  expect(app.texts()).toContain("second line");
  expect(app.texts().includes("first line")).toBe(false);
  await app.press("id:tool-review-tc-3-1");
  expect(app.texts()).toContain("first line");
  expect(app.texts()).toContain("second line");
  expect(app.texts().indexOf("second line") > app.texts().indexOf("first line")).toBe(true);
});

test("streaming tool runs stay open through partial results and fold on idle", async () => {
  const app = await open("./ToolRun.fixture.tsx", {platform:"windows", width:1000, height:900});
  const group = () => app.accessibility("id:tool-run-toggle-tc-1");
  await app.press("id:append");
  await app.press("id:paths");
  expect(group()?.name).toBe("Running 2 commands");
  expect(group()?.expanded).toBe(true);
  expect(app.texts()).toContain("git diff");
  await app.press("id:finish");
  expect(group()?.name).toBe("Ran 2 commands");
  expect(group()?.expanded).toBe(true);
  await app.press("id:settle");
  expect(group()?.expanded).toBe(false);
  expect(app.texts()).not.toContain("git diff");
});

test("streaming tool runs stop auto-opening after text and stop running after a new prompt", async () => {
  const app = await open("./ToolRun.fixture.tsx", {platform:"windows", width:1000, height:900});
  const group = () => app.accessibility("id:tool-run-toggle-tc-1");
  await app.press("id:append");
  await app.press("id:mentions");
  expect(group()?.expanded).toBe(false);
  expect(group()?.name).toBe("Running 2 commands");
  await app.press("id:round");
  expect(group()?.name).toBe("Ran 2 commands");
});

test("streaming tool runs grow, settle, and retain manual expansion", async () => {
  // Leave room below the fixture's event controls for both command rows.
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 800, height: 800 });
  expect(app.texts()).toContain("git status");
  await app.press("id:append");
  expect(app.texts()).toContain("git diff");
  expect(app.accessibility("id:tool-run-toggle-tc-1")?.expanded).toBe(true);
  await app.press("id:tool-run-toggle-tc-1");
  expect(app.accessibility("id:tool-run-toggle-tc-1")?.expanded).toBe(false);
  await app.press("id:tool-run-toggle-tc-1");
  await app.press("id:tool-toggle-tc-1");
  await app.press("id:finish");
  await app.press("id:settle");
  expect(app.texts()).toContain("clean");
  expect(app.texts()).toContain("Exit code 0");
});

test("command result paths follow reconnection and do not scan beyond the scroll window",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:many-paths");
  await app.press("id:tool-toggle-tc-1");
  await app.wait(80);
  await app.press("id:connect");
  await app.wait(150);
  expect(app.layout("id:reply-file-src/part0.ts")).not.toBeNull();
  expect(app.layout("id:reply-file-src/part79.ts")).toBeNull();
  await app.scroll("id:tool-cli-tc-1",3000);
  await app.waitFor("id:reply-file-src/part79.ts");
});

test("command result paths confirm on the session machine before opening and leave other output literal",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:connect");
  await app.press("id:paths");
  await app.press("id:tool-toggle-tc-1");
  await app.waitFor("id:reply-file-src/notes.txt:1");
  expect(app.layout("id:reply-file-src/absent.ts")).toBeNull();
  expect(app.texts().some(t=>t.includes("*literal* [link](https://example.org)"))).toBe(true);
  await app.press("id:reply-file-src/notes.txt:1");
  await app.waitUntil(()=>app.texts().includes("Attachment preview"));
});

test("streaming tool runs preserve full output and stop on an interrupted turn", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 1100, height: 980 });
  const top=app.layout("id:tool-toggle-tc-1")!.y;
  await app.press("id:tool-toggle-tc-1");
  expect(app.layout("id:tool-toggle-tc-1")!.y).toBe(top);
  expect(app.accessibility("id:tool-toggle-tc-1")?.expanded).toBe(true);
  expect(app.texts()).toContain("Running command");
  await app.press("id:stop");
  expect(app.texts()).toContain("Ran command");
  await app.press("id:long");
  const region=app.layout("id:tool-cli-tc-1")!;
  expect(region.height).toBe(160);
  expect(app.layout("id:tool-output-tc-1")).toBeNull();
  expect(app.texts()).toContain("line\n".repeat(14)+"last");
  await app.scroll("id:tool-cli-tc-1",200);
  expect(app.layout("id:tool-toggle-tc-1")!.y).toBe(top);
});

test("streaming tool runs disclose unmatched output without inventing input",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:orphan");
  const top=app.layout("id:tool-toggle-tr-2")!.y;
  await app.press("id:tool-toggle-tr-2");
  expect(app.texts().includes("Input")).toBe(false);
  expect(app.accessibility("id:tool-output-tr-2")?.expanded).toBe(false);
  await app.press("id:tool-output-tr-2");
  expect(app.accessibility("id:tool-output-tr-2")?.expanded).toBe(true);
  expect(app.texts()).toContain("detail\n".repeat(20)+"final line");
  expect(app.layout("id:tool-toggle-tr-2")!.y).toBe(top);
  await app.press("id:append");
  expect(app.texts()).toContain("Show less");
});

test("streaming tool runs keep empty pending rows static",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:empty-tool");
  expect(app.texts()).toContain("ListResources");
  expect(app.layout("id:tool-toggle-tc-3")).toBeNull();
});

test("command preview labels a failed batch without blaming the first command", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 900, height: 900 });
  await app.press("id:combined");
  await app.press("id:tool-run-toggle-tc-3");
  await app.press("id:command-preview-tc-3-0");
  expect(app.texts()).toContain("Combined output for this batch");
  expect(app.texts()).toContain("Batch interrupted");
  expect(app.texts()).toContain("Failed");
  expect(app.texts().includes("Exit code 1")).toBe(false);
});

test("command preview matches out-of-order Codex text blocks to the command index", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform:"windows",width:1000,height:1000 });
  await app.press("id:block-batch");
  await app.press("id:tool-run-toggle-tc-3");
  await app.press("id:command-preview-tc-3-1");
  expect(app.texts()).toContain("$");
  expect(app.texts()).toContain("git tag");
  expect(app.texts()).toContain("v2.1");
  expect(app.texts().some(line=>line.includes("* topic"))).toBe(false);
});

test("command preview opens only the requested completed operation from a Codex batch", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 900, height: 900 });
  await app.press("id:batch");
  await app.press("id:tool-run-toggle-tc-3");
  await app.press("id:command-preview-tc-3-1");
  expect(app.texts()).toContain("$");
  expect(app.texts()).toContain("git tag");
  expect(app.texts()).toContain("v1.2");
  expect(app.texts()).toContain("Exit code 0");
  expect(app.texts().includes("* feature")).toBe(false);
});

test("tool failure labels take space only while inspecting the row", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform:"windows", width:900, height:900 });
  await app.press("id:failed-command");
  const width = () => app.layout("id:tool-failure-tc-1")?.width ?? 0;
  expect(width()).toBe(0);
  await app.hover("id:tool-toggle-tc-1");
  expect(width()).toBeGreaterThan(0);
  expect(app.texts()).toContain("Exit code 2");
  await app.hover("id:failed-command");
  expect(width()).toBe(0);
  for (let i=0; i<120 && !width(); i++) await app.keyboard.press("tab");
  expect(width()).toBeGreaterThan(0);
  await app.keyboard.press("enter");
  expect(app.accessibility("id:tool-toggle-tc-1")?.expanded).toBe(true);
});

test("command preview and details keep long shell code literal and wrapped",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:810,height:1050});
  await app.press("id:shell-code");
  const code="echo 'literal [url](file) <tag>'\nexport COUNT=42\nprintf '%s' '"+ "abcdef".repeat(24)+"'";
  for (const [trigger,blockId] of [["tool-toggle-tc-3","tc-3"],["command-preview-tc-3","preview"]]) {
    await app.press("id:"+trigger);
    expect(app.texts()).toContain(code);
    const block=app.layout("id:command-code-"+blockId)!;
    expect(block.width < 810).toBe(true);
    expect(block.height).toBeGreaterThan(3*16);
  }
});

test("command preview preserves uncapped output and the failure code", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 900, height: 1000 });
  await app.press("id:failed-command");
  await app.press("id:command-preview-tc-1");
  expect(app.texts()).toContain("$");
  expect(app.texts()).toContain("git status");
  expect(app.texts()).toContain("Exit code 2");
  expect(app.texts()).toContain("message\n".repeat(14)+"last");
  await app.press("id:bound-default");
  expect(app.texts()).toContain("退出码 2");
  expect(app.texts()).toContain("message\n".repeat(14)+"last");
});

test("Codex commands in one batch open independently with their own output", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 1050, height: 1050 });
  await app.press("id:batch");
  await app.press("id:tool-run-toggle-tc-3");
  await app.press("id:tool-toggle-tc-3-0");
  expect(app.texts()).toContain("* feature");
  expect(app.texts().includes("v1.2")).toBe(false);
  await app.press("id:tool-toggle-tc-3-1");
  expect(app.texts()).toContain("v1.2");
  expect(app.texts()).toContain("* feature");
});

for(const source of ['await eval(load("commands"))("git status","git diff")',
    'await eval(load("batch"))(["git status","git diff"])',
    "// @exec: {\"yield_time_ms\":10}\nawait eval(load('commands'))('git status', 'git diff');"]){
test("a successful stored helper only disappears when every command and result survives: "+(source.startsWith("//")?"timed":source.includes("[")?"array":"plain"),()=>{
  let state=emptyTranscriptState();
  function push(kind:string,data:Record<string,unknown>) {
    state=reduceSessionEvent(state,{type:"session.event",sessionId:"s",seq:state.lastSeq+1,event:{kind,data}});
  }
  push("tool_call",{toolCallId:"cell",name:"exec",input:{input:source}});
  for (const [command,output] of [["git diff","patch"],["git status","modified"]]) {
    const toolCallId="exec-"+output;
    push("tool_call",{toolCallId,name:"commandExecution",input:{command}});
    push("tool_result",{toolCallId,output,exitCode:0,isError:false});
  }
  const pending=state;
  const calls=()=>buildTranscriptDisplay(state).items.flatMap(r=>r.kind==="tool_run"?r.calls.map(c=>c.toolName):[]);
  const output="Script completed\nWall time: 0.2 seconds\nOutput:\nmodified\npatch";
  push("tool_result",{toolCallId:"cell",output:output+"\nextra",isError:false});
  expect(calls()).toEqual(["exec","commandExecution","commandExecution"]);
  state=pending;
  push("tool_result",{toolCallId:"cell",output,isError:false});
  expect(calls()).toEqual(["commandExecution","commandExecution"]);
});
}

test("stored helper with command options shows only the two native rows and their own output",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:950});
  await app.press("id:helper-batch");
  await app.waitFor("id:tool-run-toggle-tc-4");
  await app.press("id:tool-run-toggle-tc-4");
  expect(app.layout("id:tool-row-tc-3")).toBeNull();
  await app.press("id:tool-toggle-tc-4");
  expect(app.texts()).toContain("v2.1");
  expect(app.texts()).not.toContain("* topic");
  await app.press("id:tool-toggle-tc-6");
  expect(app.texts()).toContain("* topic");
});

test("open tool details and history dots follow the selected language without losing output",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:950});
  await app.press("id:helper-batch");
  await app.waitFor("id:tool-run-toggle-tc-4");
  await app.press("id:tool-run-toggle-tc-4");
  await app.press("id:tool-toggle-tc-4");
  for(const [button,summary,input,exit,jump,question] of [
    ["bound-default","已运行 2 条命令","代理输入","退出码 0","跳转到：Inspect branches","提问"],
    ["running-long","2 コマンドを実行しました","エージェントへの入力","終了コード 0","移動先: Inspect branches","質問"],
  ]){
    await app.press("id:"+button);
    expect(app.accessibility("id:tool-run-toggle-tc-4")?.name).toBe(summary);
    for(const text of [input,exit,"v2.1"])expect(app.texts()).toContain(text);
    expect(app.accessibility("id:round-dot-1")?.name).toBe(jump);
    await app.hover("id:round-dot-1");
    await app.waitUntil(()=>app.texts().includes(question));
  }
});

test("parallel stored helper keeps each native result when the second command finishes first",()=>{
  let state=emptyTranscriptState();
  function push(kind:string,data:Record<string,unknown>) {
    state=reduceSessionEvent(state,{type:"session.event",sessionId:"s",seq:state.lastSeq+1,event:{kind,data}});
  }
  push("tool_call",{toolCallId:"cell",name:"functions.exec",input:{input:'await eval(load("batch"))("git status","git diff")'}});
  push("tool_call",{toolCallId:"exec-a",name:"commandExecution",input:{command:"git status"}});
  push("tool_call",{toolCallId:"exec-b",name:"commandExecution",input:{command:"git diff"}});
  push("tool_result",{toolCallId:"exec-b",output:"patch",exitCode:0,isError:false});
  push("tool_result",{toolCallId:"exec-a",output:"modified",exitCode:0,isError:false});
  const partial=state;
  const run=()=>buildTranscriptDisplay(state).items.find(r=>r.kind==="tool_run")!;
  const complete=()=>push("tool_result",{toolCallId:"cell",output:"Script completed\nWall time: 0.2 seconds\nOutput:\nmodified\npatch",isError:false});
  expect(run().calls.length).toBe(2);
  push("assistant_text",{text:"additional context"});
  complete();
  expect(run().calls.length).toBe(3);
  state=partial;
  complete();
  const done=run();
  expect(done.calls.map(c=>done.results[c.toolCallId!].text)).toEqual(["modified","patch"]);
});

test("tool steps replace pending Codex wrappers and keep reused ids separate", () => {
  let state = emptyTranscriptState();
  function push(kind: string, data: Record<string, unknown>) {
    state = reduceSessionEvent(state, {
      type: "session.event", sessionId: "s", seq: state.lastSeq + 1, event: { kind, data },
    });
  }
  push("tool_call", { toolCallId: "cell", name: "exec", input: "tools.exec_command({cmd: 'cargo test'})" });
  push("status", { phase: "codex_command_completed", detail: { id: "native", command: ["cargo", "test"], output: "ok" } });
  push("tool_call", { toolCallId: "other", name: "Bash", subagentId: "child" });
  const runs = () => buildTranscriptDisplay(state).items.filter(row => row.kind === "tool_run");
  expect(runs()[0].calls.map(c => c.toolName)).toEqual(["commandExecution"]);
  state = emptyTranscriptState();
  for (const name of ["one", "two"]) {
    push("tool_call", { toolCallId: "reused", name: "Read", input: { file_path: name } });
    push("tool_result", { toolCallId: "reused", output: name });
  }
  const run = runs()[0];
  expect(run.calls.map(c => run.results[c.toolCallId!].text)).toEqual(["one", "two"]);
});

test("agent runs are hidden without hiding interactive chats or takeovers", () => {
  const base = { machineId: "m", vendor: "codex", cwd: ".", lastSeq: 0 };
  const rows = [
    { ...base, sessionId: "child", parentSessionId: "job" },
    { ...base, sessionId: "job", automated: true },
    { ...base, sessionId: "legacy", spawnSource: "codex-exec" as const },
    { ...base, sessionId: "owned", tracked: true, automated: true },
    { ...base, sessionId: "chat" },
  ];
  expect(listedSessions(rows, false).map(s => s.sessionId)).toEqual(["owned", "chat"]);
  expect(listedSessions(rows, true).map(s => s.sessionId)).toEqual(["job", "legacy", "owned", "chat"]);
});

test("history rail keeps precise wheel deltas, converts lines and leaves pinch zoom alone",()=>{
  expect(railWheelDelta(-3,"lines",false)).toBe(-48);
  expect(railWheelDelta(1.5,"points",false)).toBe(1.5);
  expect(railWheelDelta(12,"points",true)).toBe(0);
});

test("history rail centers the newest visible prompt and follows keyboard focus",async()=>{
  const app=await open("./HistoryRail.fixture.tsx",{platform:"windows",width:440,height:440});
  const mark=(n:number)=>app.layout("id:round-mark-"+n)!;
  expect(mark(20).y+4).toBe(220);
  expect(mark(19).width).toBe(8);
  await app.keyboard.press("tab");
  await app.wait(250);
  // Native Tab starts at the first visible button in the clipped rail.
  expect(mark(10).y+3).toBe(220);
  expect(app.texts()).not.toContain("Question");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("Selected 10");
});

test("history rail waits for deliberate hover and keeps the summary open over the panel",async()=>{
  const app=await open("./HistoryRail.fixture.tsx",{platform:"windows",width:440,height:440,clock:{}});
  await app.hover("id:round-dot-20");
  await app.wait(275);
  await app.hover("id:round-dot-19");
  await app.wait(175);
  expect(app.texts()).not.toContain("Question");
  await app.wait(250);
  expect(app.texts()).toContain("Question");
  const original=app.layout("text:Final answer")!;
  await app.hover("text:Final answer");
  await app.keyboard.press("f6");
  await app.wait(230);
  expect(app.texts()).toContain("Answer 19 updated");
  expect(app.layout("text:Final answer")?.y).toBe(original.y);
  expect(app.texts()).toContain("Question");
  await app.keyboard.press("escape");
  expect(app.texts()).not.toContain("Question");
  await app.hover("id:round-dot-20");
  await app.wait(450);
  expect(app.texts()).toContain("Question");
  await app.hover("text:Selected 19,20");
  await app.wait(100);
  expect(app.texts()).not.toContain("Question");
});

test("history rail keeps the active end in view while scrolling a long transcript", async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1050,height:710});
  const before=app.layout("id:transcript-list")!.x;
  await app.press("id:history");
  await app.scroll("id:transcript-list",100000);
  await app.wait(260);
  if(!app.texts().includes("Answer 19")) await app.scroll("id:transcript-list",100000);
  await app.wait(260);
  const rail=app.layout("id:round-nav-rail")!;
  const newest=app.layout("id:round-mark-20")!;
  expect(newest.width).toBe(8);
  expect(newest.y+newest.height).toBeLessThan(rail.y+rail.height);
  expect(app.layout("id:transcript-list")!.x).toBe(before);
  await app.scroll("id:transcript-list",-100000);
  await app.wait(260);
  const first=app.layout("id:round-mark-0")!;
  expect(first.width).toBe(8);
  expect(first.y).toBeGreaterThan(rail.y);
});

test("history summary stops calling an intermediate progress note the final answer once a tool starts",()=>{
  let state=emptyTranscriptState();
  const send=(kind:string,data:Record<string,unknown>)=>{
    state=reduceSessionEvent(state,{type:"session.event",sessionId:"a",seq:state.lastSeq+1,event:{kind,data}});
  };
  send("user_message",{text:"Check"});
  send("assistant_text",{text:"Looking into it"});
  send("tool_call",{id:"cmd",name:"Bash",input:{command:"git status"}});
  const answer=()=>buildTranscriptDisplay(state,new WeakSet()).rounds[0].answer;
  expect(answer()).toBeUndefined();
  send("assistant_text",{text:"**Clean**"});
  expect(answer()).toBe("Clean");
  send("assistant_text",{text:"\n\n# Summary"});
  const folded=buildTranscriptDisplay(state,new WeakSet()).items;
  expect(folded.flatMap(row=>row.kind==="entry" && row.entry.kind==="assistant"?[row.entry.text]:[]))
    .toEqual(["**Clean**","\n\n# Summary"]);
});

test("history shows the opening reply without inventing its missing prompt",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1050,height:940});
  await app.press("id:finish");
  await app.hover("id:round-dot-0");
  await app.wait(550);
  expect(app.texts()).toContain("No prompt loaded");
  expect(app.accessibility("id:round-dot-0")?.name).toBe("Jump to this prompt");
  await app.press("id:round");
  expect(app.accessibility("id:round-dot-1")?.name).toBe("Jump to: Explain the change");
});

test("transcript dividers separate gaps over one hour and local day changes without shifting prompt targets",()=>{
  let state=emptyTranscriptState();
  const times=[[12,20,0],[12,21,0],[12,22,1],[12,23,0],[13,0,0]];
  for (const [i,[day,hour,minute]] of times.entries()) {
    const ts=new Date(2026,0,day,hour,minute).toISOString();
    state=reduceSessionEvent(state,{type:"session.event",sessionId:"s",seq:i+1,ts,
      event:{kind:"user_message",data:{text:"Question "+i}}});
  }
  const display=buildTranscriptDisplay(state,{has:()=>false});
  expect(display.items.map(row=>row.kind)).toEqual(["entry","entry","time_divider","entry","entry","time_divider","entry"]);
  expect(display.roundDisplayIndices).toEqual([0,1,3,4,6]);
  expect(buildTranscriptDisplay({...state,history:undefined}).roundDisplayIndices).toEqual(display.roundDisplayIndices);
});

test("history marks every visible round, including a reply with its question above the viewport", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 1050, height: 940 });
  await app.press("id:round");
  await app.press("id:round");
  const sizes = () => [1, 2].map(i => app.layout("id:round-mark-" + i)?.width);
  expect(sizes()).toEqual([8, 8]);
  await app.press("id:essay");
  await app.scroll("id:transcript-list", 1050);
  expect(sizes()).toEqual([6, 6]);
  expect(app.layout("id:round-mark-3")?.width).toBe(8);
});

test("response header sticks to the transcript while scrolling a long answer", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 900, height: 650 });
  await app.press("id:essay");
  await app.scroll("id:transcript-list", 600);
  const list = app.layout("id:transcript-list")!;
  const header = app.layout("id:pinned-round-header-u-2")!;
  expect(header.y - list.y).toBe(20);
});

test("a replay starting inside a response keeps its header without inventing a prompt", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 900, height: 650 });
  await app.press("id:fragment");
  await app.scroll("id:transcript-list", 600);
  expect(app.texts()).toContain("Codex");
  expect(app.texts().includes("You")).toBe(false);
  expect(app.layout("id:pinned-round-header-tc-1")!.y - app.layout("id:transcript-list")!.y).toBe(20);
  await app.press("id:essay");
  expect(app.layout("id:composer-read-only")!.hidden).toBe(false);
  await app.scroll("id:transcript-list", 1800);
  await app.scroll("id:transcript-list", 600);
  expect(app.layout("id:pinned-round-header-tc-1")).toBeNull();
  expect(app.layout("id:pinned-round-header-u-3")!.y - app.layout("id:transcript-list")!.y).toBe(20);
});

for (const [fixture,input] of [["Controls","draft-prompt-input"],["Typeahead","composer-input"]]) {
  test("video paste stages a reference without inserting its clipboard fallback: "+input,async()=>{
    const app=await open("./"+fixture+".fixture.tsx",{platform:"windows",width:920,height:900});
    const field="id:"+input;
    const clip=LocalDaemon.stageAttachment(null,"capture.mp4","AP+A");
    const name=clip.replaceAll("\\","/").split("/").pop()!;
    await app.paste(field,{files:[clip],text:"do not insert"});
    await app.waitFor("text:"+name);
    expect(app.value(field)).toBe("");
  });

  test("image paste stages a screenshot without inserting its clipboard fallback: "+input,async()=>{
    const app=await open("./"+fixture+".fixture.tsx",{platform:"windows",width:920,height:900});
    const field="id:"+input;
    await app.paste(field,{text:"Look: "});
    await app.paste(field,{files:["icon.png"],text:"do not insert"});
    await app.waitFor("text:icon.png");
    expect(app.value(field)).toBe("Look: ");
    await app.paste(field,{text:"details"});
    expect(app.value(field)).toBe("Look: details");
  });
}

function stagedDiagram() {
  const path=LocalDaemon.stageAttachment(null,"diagram.png","AP+A").replaceAll("\\","/");
  const name=path.split("/").pop()!;
  const uri="file://"+(path.startsWith("/")?"":"/")+path.split("/").map(part=>/^[A-Za-z]:$/.test(part)?part:encodeURIComponent(part)).join("/");
  return {name,uri};
}

test("new chat file drop preserves the prompt and respects the folder requirement",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:920,height:900});
  const {name,uri}=stagedDiagram();
  const field="id:draft-prompt-input";
  await app.paste(field,{text:"Review this"});
  await app.dropFiles(field,[uri]);
  await app.waitFor("text:"+name);
  expect(app.value(field)).toBe("Review this");
  await app.press("id:draft-clear-folder");
  const blocked=await app.dropFiles(field,[uri]).then(()=>"",String);
  expect(blocked).toContain("listens to `onFileDrop`");
  expect(app.texts().filter(t=>t===name).length).toBe(1);
  expect(app.enabled("id:spawn-submit-btn")).toBe(false);
});

test("new chat file reads block sending and cannot restore discarded attachments",async()=>{
  const {store,calls}=connectedStore();
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  store.draftText.set("Check this");
  let finish!:()=>void;
  const waiting=new Promise<void>(resolve=>{finish=resolve;});
  const reading=store.readDraftAttachments(async()=>{
    await waiting;
    return {files:[{id:"late",payload:"AA==",name:"secret.txt",bytes:1}],error:"Some files failed"};
  });
  expect(store.draftReading()).toBe(true);
  await store.spawnNewSession();
  expect(calls).not.toContain("relay:spawn");
  store.openNewChatDraft(undefined,"local");
  expect(store.draftReading()).toBe(false);
  store.openNewChatDraft("/repo","a");
  expect(store.draftReading()).toBe(true);
  store.cancelDraft();
  store.openNewChatDraft("/repo","a");
  expect(store.draftReading()).toBe(false);
  finish();
  await reading;
  expect(store.draftFiles()).toEqual([]);
  expect(store.draftAttachError()).toBeNull();
  store.spawnVendor.set("claude");
  await store.spawnNewSession("Send now");
  expect(calls).toContain("relay:spawn");
});

test("live composer file drop holds Send until local reading finishes",async()=>{
  const app=await open("./Typeahead.fixture.tsx",{platform:"windows",width:920,height:900});
  await app.paste("id:composer-input",{text:"Review this"});
  await app.press("id:read");
  expect(app.accessibility("id:send-btn")?.disabled).toBe(true);
  await app.keyboard.press("enter");
  expect(app.value("id:composer-input")).toBe("Review this");
  await app.press("id:switch-chat");
  await app.paste("id:composer-input",{text:"Different chat"});
  expect(app.accessibility("id:send-btn")?.disabled).toBe(false);
  await app.press("id:finish");
  await app.wait(60);
  expect(app.texts()).not.toContain("report.txt");
  await app.press("id:switch-chat");
  await app.waitFor("text:report.txt");
  expect(!!app.accessibility("id:send-btn")?.disabled).toBe(false);
});

test("live composer file drop becomes available only after the chat is writable",async()=>{
  const app=await open("./Occupied.fixture.tsx",{platform:"windows",width:1100,height:900});
  const {name,uri}=stagedDiagram();
  const blocked=await app.dropFiles("id:occupied-notice",[uri]).then(()=>"",String);
  expect(blocked).toContain("listens to `onFileDrop`");
  await app.press("id:work");
  await app.dropFiles("id:composer-input",[uri]);
  await app.waitFor("text:"+name);
});

test("live composer file drop keeps duplicate filenames independent and skips links",async()=>{
  const app=await open("./Typeahead.fixture.tsx",{platform:"windows",width:920,height:900});
  const {name,uri}=stagedDiagram();
  const field="id:composer-input";
  await app.paste(field,{text:"Check both."});
  await app.dropFiles(field,["https://example.com/ignored.png",uri,uri]);
  await app.waitFor("text:"+name);
  expect(app.texts().filter(t=>t===name).length).toBe(2);
  expect(app.value(field)).toBe("Check both.");
  expect(app.layout("id:composer-attach-error")).toBeNull();
  await app.press("label:remove "+name+" >> nth=0");
  expect(app.texts().filter(t=>t===name).length).toBe(1);
  await app.dropFiles(field,[uri+".missing",uri,uri+".missing"]);
  await app.waitFor("id:composer-attach-error");
  expect(app.texts().join(" ").split("Could not read dropped file.").length).toBe(2);
  expect(app.texts().filter(t=>t===name).length).toBe(2);
});

test("image paste with no draft folder keeps only the clipboard text",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:920,height:880});
  await app.press("id:draft-clear-folder");
  await app.paste("id:draft-prompt-input",{files:["icon.png"],text:"plain fallback"});
  expect(app.value("id:draft-prompt-input")).toBe("plain fallback");
  expect(app.texts().includes("icon.png")).toBe(false);
});

test("mention space commits only a typed unique name, never a paste or dismissed choice",async()=>{
  const app=await open("./Typeahead.fixture.tsx",{platform:"windows",width:640,height:540});
  const field="id:composer-input";
  const notice="This goes to the people you named, not to the agent.";
  await app.paste(field,{text:"@Ali"});
  await app.keyboard.press("space");
  expect(app.texts()).toContain("Ali Chen");
  expect(app.texts()).not.toContain(notice);
  await app.paste(field,{text:"@Sam 1 "});
  expect(app.texts()).not.toContain(notice);
  await app.paste(field,{text:"@Sam "});
  await app.keyboard.press("escape");
  await app.keyboard.press("2");
  await app.keyboard.press("space");
  expect(app.texts()).not.toContain(notice);
  await app.paste(field,{text:"@sam 3"});
  await app.keyboard.press("space");
  expect(app.texts()).toContain(notice);
  expect(app.value(field)).toBe("@Ali @Sam 1 @Sam 2 @Sam 3 ");
});

test("composer typeahead leaves candidate navigation to the IME and resumes after cancellation",async()=>{
  const app=await open("./Typeahead.fixture.tsx",{platform:"windows",width:640,height:520});
  const field="id:composer-input";
  await app.paste(field,{text:"@Sa"});
  await app.compose(field,"ni");
  await app.keyboard.press("down");
  await app.compose(field,"");
  expect(app.accessibility("id:mention-person-user0")?.selected).toBe(true);
  await app.keyboard.press("down");
  await app.keyboard.press("tab");
  expect(app.value(field)).toBe("@Sam 1 ");
});

test("composer typeahead leaves Escape and Enter to the IME instead of dismissing or accepting a command",async()=>{
  const app=await open("./Typeahead.fixture.tsx",{platform:"windows",width:640,height:520});
  const field="id:composer-input";
  await app.paste(field,{text:"/"});
  await app.compose(field,"ni");
  await app.keyboard.press("escape");
  expect(app.texts()).toContain("12 commands available");
  await app.compose(field,"hao");
  await app.keyboard.press("enter");
  await app.compose(field,"");
  expect(app.value(field)).toBe("/");
  await app.keyboard.press("enter");
  expect(app.value(field)).toBe("/task0 ");
});

test("draft slash keeps IME navigation out of the command list",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:720,height:820});
  const field="id:draft-prompt-input";
  await app.paste(field,{text:"/"});
  expect(app.accessibility("id:slash-cmd-goal")?.selected).toBe(true);
  await app.compose(field,"ni");
  await app.keyboard.press("down");
  await app.compose(field,"");
  await app.keyboard.press("tab");
  expect(app.value(field)).toBe("/goal ");
});

test("composer typeahead keeps the replacement highlighted when the previous option detaches",()=>{
  const nav=suggestionNavigation();
  const old=nav.option(0);
  const next=nav.option(0);
  const node={} as import("nsh").ViewRef;
  old({} as import("nsh").ViewRef);
  next(node);
  old(null);
  expect(nav.active(0)).toBe(node);
  next(null);
  expect(nav.active(0)).toBeNull();
});

test("composer typeahead groups vendor commands without adding an extra keyboard stop",async()=>{
  const app=await open("./Typeahead.fixture.tsx",{platform:"windows",width:640,height:540});
  await app.paste("id:composer-input",{text:"/"});
  expect(app.texts()).toContain("12 commands available");
  expect(app.texts().filter(t=>t==="Codex commands").length).toBe(1);
  expect(app.layout("text:Check workspace 0")!.y).toBeGreaterThan(app.layout("text:/task0")!.y);
  await app.keyboard.press("up");
  await app.wait(70);
  const last=app.layout("id:slash-cmd-task11")!;
  const menu=app.layout("id:slash-command-menu")!;
  expect(last.y+last.height<=menu.y+menu.height).toBe(true);
  await app.keyboard.press("enter");
  expect(app.value("id:composer-input")).toBe("/task11 ");
  expect(app.texts().includes("12 commands available")).toBe(false);
});

test("composer typeahead escapes clipping below a high composer and follows window resizing",async()=>{
  const app=await open("./Typeahead.fixture.tsx",{platform:"windows",width:640,height:540});
  await app.paste("id:composer-input",{text:"/"});
  await app.wait(60);
  const box=app.layout("id:slash-command-menu")!;
  const input=app.layout("id:composer-input")!;
  expect(box.y).toBeGreaterThan(input.y+input.height);
  expect(box.width).toBe(320);
  await app.setViewport(290,330);
  await app.wait(100);
  const small=app.layout("id:slash-command-menu")!;
  expect(small.x+small.width).toBeLessThan(283);
  expect(small.y+small.height).toBeLessThan(323);
  await app.setViewport(640,540);
  await app.wait(100);
  expect(app.layout("id:slash-command-menu")!.height).toBe(box.height);
  await app.keyboard.press("down");
  await app.keyboard.press("tab");
  expect(app.value("id:composer-input")).toBe("/task1 ");
});

test("composer typeahead inserts a person before trailing punctuation at the caret",()=>{
  const {store,relay}=connectedStore();
  store.draftMode.set(false);
  store.relayUrl.set("https://home.example");
  relay.emit({type:"presence",sessionId:"chat",sourceMachineId:"a",viewers:[{name:"Sam",userId:"sam"}]});
  store.composerDraft.set("Hi @Sa!");
  expect(store.pickPerson("sam",6)).toBe(7);
  expect(store.composerDraft()).toBe("Hi @Sam!");
});

test("composer typeahead scrolls to the last person and accepts it with Tab",async()=>{
  const app=await open("./Typeahead.fixture.tsx",{platform:"windows",width:640,height:520});
  await app.paste("id:composer-input",{text:"@Sa"});
  await app.keyboard.press("up");
  await app.wait(100);
  const menu=app.layout("id:inline-mention-menu")!;
  expect(app.texts()).toContain("10 names available");
  expect(app.accessibility("id:mention-person-user9")?.selected).toBe(true);
  const last=app.layout("id:mention-person-user9")!;
  expect(last.y+last.height).toBeLessThan(menu.y+menu.height);
  await app.keyboard.press("tab");
  expect(app.value("id:composer-input")).toBe("@Sam 9 ");
});

test("composer typeahead keeps mention picks on screen and returns typing to the input",async()=>{
  const app=await open("./Typeahead.fixture.tsx",{platform:"windows",width:640,height:520});
  await app.paste("id:composer-input",{text:"@Sa"});
  await app.wait(60);
  const box=app.layout("id:inline-mention-menu")!;
  expect(box.y).toBeGreaterThan(app.layout("id:composer-input")!.y);
  expect(box.width).toBe(256);
  await app.press("id:mention-person-user1");
  await app.keyboard.press("x");
  expect(app.value("id:composer-input")).toBe("@Sam 1 x");
});

test("slash menu completes advertised models without running commands and keeps refusals visible",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1050,height:900});
  await app.press("id:models");
  await app.paste("id:composer-input",{text:"/"});
  expect(app.texts()).toContain("Explain selected code");
  expect(app.texts().some(x=>x.includes("cannot do this in place"))).toBe(true);
  await app.press("id:slash-cmd-model");
  expect(app.value("id:composer-input")).toBe("/model ");
  expect(app.texts()).toContain("Next model");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  expect(app.value("id:composer-input")).toBe("/model next ");
  expect(app.layout("id:model-rebind-confirm")).toBeNull();
});

test("slash actions send vendor instructions, retain unavailable 1M requests and avoid raw command delivery",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1050,height:900});
  await app.press("id:models");
  await app.paste("id:composer-input",{text:"/init testing"});
  await app.press("id:send-btn");
  expect(app.texts().some(t=>t.includes("AGENTS.md") && t.includes("Additional focus: testing"))).toBe(true);
  await app.paste("id:composer-input",{text:"/1m on"});
  await app.press("id:send-btn");
  expect(app.texts()).toContain("The current model does not offer a 1M context variant.");
  expect(app.value("id:composer-input")).toBe("/1m on");
});

test("slash actions open a fresh draft in the current folder",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1080,height:940});
  await app.press("id:models");
  await app.paste("id:composer-input",{text:"/new"});
  await app.press("id:send-btn");
  await app.waitFor("id:draft-prompt-input");
  expect(app.value("id:draft-prompt-input")).toBe("");
  expect(app.texts()).toContain("Draft provider: codex");
  expect(app.texts()).toContain("/repo");
});

test("slash actions route advertised 1M through the live model restart confirmation",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1080,height:940});
  await app.press("id:long-model");
  await app.paste("id:composer-input",{text:"/1m off"});
  await app.press("id:send-btn");
  expect(app.value("id:composer-input")).toBe("");
  expect(app.layout("id:model-rebind-confirm")).toBeNull();
  await app.paste("id:composer-input",{text:"/1m on"});
  await app.press("id:send-btn");
  await app.press("id:model-rebind-confirm");
  expect(app.texts()).toContain("Confirmed: base[1m]");
  await app.paste("id:composer-input",{text:"/1m maybe"});
  await app.press("id:send-btn");
  expect(app.texts()).toContain("/1m needs something after it.");
  expect(app.value("id:composer-input")).toBe("/1m maybe");
});

test("slash menu keeps a refused command editable on Send",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1050,height:900});
  await app.press("id:models");
  await app.paste("id:composer-input",{text:"/go"});
  await app.press("id:slash-cmd-goal");
  expect(app.layout("id:slash-command-menu")).toBeNull();
  await app.press("id:send-btn");
  expect(app.texts()).toContain("/goal is not available here.");
  expect(app.value("id:composer-input")).toBe("/goal ");
});

test("Escape dismisses the command menu before interrupting a running turn in the composer", async () => {
  const app = await open("./Occupied.fixture.tsx",{platform:"windows",width:1100,height:900});
  await app.press("id:work");
  await app.wait(50);
  expect(app.texts()).toContain("esc to interrupt");
  await app.paste("id:composer-input",{text:"/new"});
  expect(app.layout("id:slash-command-menu")!.hidden).toBe(false);
  await app.keyboard.press("escape");
  expect(app.texts().includes("Interrupted")).toBe(false);
  expect(app.layout("id:slash-command-menu")).toBeNull();
  await app.keyboard.press("escape");
  expect(app.texts()).toContain("Interrupted");
});

test("an untracked Gemini mirror can have a live plan without offering a managed interrupt", () => {
  const s = {sessionId:"mirror",machineId:"local",vendor:"gemini",cwd:"/repo",state:"dead",status:"running",lastSeq:2};
  const running = reduceSessionEvent(emptyTranscriptState(), {type:"session.event",sessionId:s.sessionId,seq:1,
    event:{kind:"state_update",data:{state:"running"}}});
  const state = reduceSessionEvent(running,{type:"session.event",sessionId:s.sessionId,seq:2,
    event:{kind:"plan",data:{entries:[{content:"Review",status:"in_progress"}]}}});
  const mirror = buildTranscriptDisplay(state,new Set(),s);
  expect(mirror.roundOpen).toBe(true);
  expect(mirror.plan?.[0].content).toBe("Review");
  expect(mirror.activity.kind).toBe("idle");
  expect(buildTranscriptDisplay(state,new Set(),{...s,tracked:true}).roundOpen).toBe(false);
});

test("activity clock handles future, missing and multi-minute timestamps", () => {
  const now = Date.parse("2026-05-24T12:02:01Z");
  expect(elapsedLabel(now,"2026-05-24T12:02:04Z")).toBe("0s");
  expect(elapsedLabel(now,"")).toBe("");
  expect(elapsedLabel(now,"2026-05-24T12:00:00Z")).toBe("2:01");
});

test("an inline plan survives the gap between tools but leaves the transcript on idle", async () => {
  const app = await open("./ToolRun.fixture.tsx", {platform:"windows", width:1100, height:870});
  await app.press("id:plan");
  expect(app.texts()).toContain("Plan 1/2");
  expect(app.accessibility("id:running-plan-toggle")?.expanded).toBe(true);
  expect(app.accessibility("id:plan-step-0")?.label).toBe("done: Read files");
  expect(app.accessibility("id:plan-step-1")?.label).toBe("in progress: Run checks (current)");
  const top=app.layout("id:running-plan-toggle")!.y;
  expect(app.texts()).toContain("Read files");
  await app.press("id:running-plan-toggle");
  expect(app.accessibility("id:running-plan-toggle")?.expanded).toBe(false);
  expect(app.layout("id:running-plan-toggle")!.y).toBe(top);
  expect(app.texts().includes("Read files")).toBe(false);
  expect(app.texts()).toContain("Run checks");
  expect(app.accessibility("id:running-plan-toggle")?.label).toBe("Plan 1/2 Run checks");
  expect(app.layout("id:activity-line")!.y).toBeLessThan(app.layout("id:composer-input")!.y);
  await app.press("id:settle");
  expect(app.layout("id:running-plan")).toBeNull();
  expect(app.layout("id:activity-line")).toBeNull();
});

test("a completed turn stays idle across metadata replay", () => {
  let state = emptyTranscriptState();
  for (const phase of ["turn/started", "turn/completed", "thread_settings_applied"]) {
    state = reduceSessionEvent(state, {
      type: "session.event", sessionId: "fixture", seq: state.lastSeq + 1, event: { kind: "status", data: { phase } },
    });
  }
  expect(state.activity).toBe(null);
  expect(state.entries).toEqual([]);
});

test("watching intermediate work survives switching chats but ends when the reply finishes off screen",()=>{
  const {store,relay,roster}=connectedStore();
  let seq=0;
  const send=(kind:string,data:Record<string,unknown>)=>relay.emit({
    type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:++seq,event:{kind,data},
  });
  send("user_message",{text:"Review"});
  send("state_update",{state:"running"});
  send("tool_call",{id:"run",name:"Bash",input:{command:"git status"}});
  send("assistant_text",{text:"Clean"});
  roster();
  const visible=()=>store.activeTranscriptDisplay().items.some(row=>row.kind==="tool_run");
  expect(visible()).toBe(false);
  store.toggleRound(store.activeTranscript().entries[0],true);
  expect(visible()).toBe(true);
  store.selectedSessionId.set(null);
  store.selectedSessionId.set("chat");
  expect(visible()).toBe(true);
  store.selectedSessionId.set(null);
  send("state_update",{state:"idle"});
  send("state_update",{state:"running"});
  roster();
  store.selectedSessionId.set("chat");
  expect(visible()).toBe(false);
});

test("response header folds the work while retaining the answer", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 1100, height: 800 });
  await app.press("id:round");
  expect(app.texts()).toContain("One change");
  expect(app.texts()).not.toContain("git log");
  await app.press("id:round-header-u-2");
  expect(app.texts()).toContain("git log");
  await app.press("id:settle");
  expect(app.texts()).not.toContain("git log");
  await app.press("id:error");
  expect(app.texts()).toContain("Late error");
  expect(app.texts()).toContain("One change");
  await app.hover("id:round-dot-1");
  await app.wait(550);
  expect(app.texts()).toContain("Final answer");
  expect(app.texts().filter(text => text === "One change").length).toBe(2);
  expect(app.texts().includes("git log")).toBe(false);
  await app.press("id:round-header-u-2");
  expect(app.texts()).toContain("git log");
  expect(app.texts()).toContain("One change");
});

test("about defers update notes, shows unseen versions then full history and records once on dismissal",async()=>{
  const app=await open("./ReleaseNotes.fixture.tsx",{platform:"windows",width:1060,height:820});
  expect(app.layout("id:about-issues")).toBeNull();
  expect(app.layout("id:about-terms")).toBeNull();
  expect(app.layout("id:history-close")).toBeNull();
  await app.press("id:settings-close-btn");
  await app.waitUntil(()=>app.texts().includes("What's new in 2.0.0"));
  expect(app.texts().includes("2.0.0 · 2026-02-02")).toBe(true);
  expect(app.texts().includes("1.0.0 · 2026-01-01")).toBe(false);
  await app.press("id:history-full");
  await app.waitUntil(()=>app.texts().includes("The changelog could not be loaded."));
  expect(app.texts().includes("2.0.0 · 2026-02-02")).toBe(true);
  await app.press("id:history-full");
  await app.waitUntil(()=>app.texts().includes("1.0.0 · 2026-01-01"));
  expect(app.texts().includes("Saved: 2.0.0")).toBe(false);
  await app.press("id:history-close");
  await app.waitUntil(()=>app.texts().includes("Saved: 2.0.0"));
  await app.press("id:reopen");
  await app.press("id:settings-close-btn");
  expect(app.layout("id:history-close")).toBeNull();
  expect(app.texts().includes("Saved: 2.0.0")).toBe(true);
});

test("about opens release history, retries failed notices and shows the official URL on browser failure",async()=>{
  const app=await open("./Diagnostics.fixture.tsx",{platform:"windows",width:1060,height:820});
  await app.press("id:about-history");
  await app.waitUntil(()=>app.texts().includes("1.0.0 · 2026-01-01"));
  await app.press("id:history-close");
  await app.press("id:about-issues");
  await app.waitUntil(()=>app.texts().includes("Could not open your browser. The page is at https://example.test/known-issues"));
  await app.press("id:about-privacy");
  await app.waitUntil(()=>app.texts().includes("Could not open your browser. The page is at https://example.test/privacy"));
  await app.press("id:about-copy-url");
  expect(app.clipboardItem()?.text).toBe("https://example.test/privacy");
  await app.press("id:about-notices");
  await app.waitUntil(()=>app.texts().includes("The third-party notices could not be loaded."));
  await app.press("id:about-notices");
  await app.waitUntil(()=>app.texts().includes("Licence text"));
  await app.press("id:about-notices");
  expect(app.texts().includes("Licence text")).toBe(false);
});

test("feedback requires review again after editing and exports the selected redacted diagnostics",async()=>{
  const app=await open("./Diagnostics.fixture.tsx",{platform:"windows",width:1060,height:820});
  await app.press("id:feedback-open");
  await app.type("id:feedback-subject","Example");
  await app.type("id:feedback-description","/home/dev/docs token=secret");
  await app.press("id:feedback-review");
  expect(app.texts().some(s=>s.includes("KAX feedback") && s.includes("~/docs") && !s.includes("secret") && !s.includes("Diagnostics"))).toBe(true);
  await app.type("id:feedback-description"," edited");
  expect(app.layout("id:feedback-preview")).toBeNull();
  await app.press("id:feedback-diagnostics");
  await app.wait(120);
  await app.press("id:feedback-review");
  expect(app.texts().some(s=>s.includes("KAX feedback") && s.includes("ready ~/repo") && !s.includes("secret"))).toBe(true);
  await app.press("id:feedback-save");
  await app.waitUntil(()=>app.texts().includes("Report saved. Attach it to your feedback when ready."));
});

test("diagnostics freezes logs until refresh and copies only the edited preview",async()=>{
  const app=await open("./Diagnostics.fixture.tsx",{platform:"windows",width:1060,height:820});
  await app.press("id:diagnostics-open");
  const initial=app.value("id:diagnostics-preview")!;
  expect(initial.includes("loading...")).toBe(true);
  await app.waitUntil(()=>!!app.layout("id:diagnostics-refresh"));
  expect(app.value("id:diagnostics-preview")).toBe(initial);
  expect(app.clipboardItem()).toBeNull();
  await app.press("id:diagnostics-refresh");
  const loaded=app.value("id:diagnostics-preview")!;
  expect(loaded.includes("ready")).toBe(true);
  expect(loaded.includes("secret")).toBe(false);
  expect(loaded.includes("/home/dev")).toBe(false);
  await app.type("id:diagnostics-preview","Reviewed");
  const edited=app.value("id:diagnostics-preview");
  expect(edited).not.toBe(loaded);
  expect(app.layout("id:diagnostics-refresh")).toBeNull();
  await app.press("id:diagnostics-copy");
  await app.waitUntil(()=>app.texts().includes("Copied. Paste it into your bug report."));
  expect(app.clipboardItem()?.text).toBe(edited);
  await app.type("id:diagnostics-preview"," changed");
  expect(app.texts().includes("Copied. Paste it into your bug report.")).toBe(false);
  await app.press("id:diagnostics-close");
  expect(app.layout("id:diagnostics-preview")).toBeNull();
  await app.press("id:diagnostics-open");
  await app.press("id:diagnostics-refresh");
  expect(app.value("id:diagnostics-preview")!.includes("kax daemon logs --lines 50")).toBe(true);
  expect(app.value("id:diagnostics-preview")!.includes("ready")).toBe(false);
});

test("provider endpoint replies require the requested machine and latest read",()=>{
  const {store,relay,local}=connectedStore();
  let count=0;
  relay.readProviders=()=>"profile-"+(++count);
  const result={type:"machine.providers.result",sourceMachineId:"a",providers:[
    {vendor:"claude",mode:"profile",activeProfileId:"p",profiles:[{id:"p",models:["chosen"],baseUrl:"  "}]},
  ]};
  const first=store.readModelProfiles("relay","a");
  const last=store.readModelProfiles("relay","a");
  local.emit({...result,requestId:last});
  relay.emit({...result,requestId:last,sourceMachineId:"b"});
  relay.emit({...result,requestId:first});
  expect(store.endpointFor("relay","a","claude").served).toBeUndefined();
  relay.emit({...result,requestId:last});
  expect(store.endpointFor("relay","a","claude").served).toEqual(["chosen"]);
  expect(store.endpointFor("relay","a","claude").endpoint).toBeUndefined();
  expect(store.endpointFor("local","a","claude").served).toBeUndefined();
  const refresh=store.readModelProfiles("relay","a");
  expect(store.endpointFor("relay","a","claude").served).toEqual(["chosen"]);
  relay.emit({...result,requestId:refresh,providers:[{...result.providers[0],profiles:[{id:"p",models:[]}]}]});
  expect(store.endpointFor("relay","a","claude").served).toBeUndefined();
  const requestId=store.readModelProfiles("relay","a");
  relay.emit({type:"nsh.relay.state",state:"disconnected"});
  relay.emit({...result,requestId});
  expect(store.endpointFor("relay","a","claude").served).toBeUndefined();
});

test("plugin confirmations require an explicit opt-in and keep the Studio chat picker",async()=>{
  expect(normalizeSettings({}).pluginConfirmationsOff).toBe(false);
  expect(normalizeSettings({pluginConfirmationsOff:1 as unknown as boolean}).pluginConfirmationsOff).toBe(false);
  expect(normalizeSettings({pluginConfirmationsOff:true}).pluginConfirmationsOff).toBe(true);
  const app=await open("./StudioTask.fixture.tsx",{platform:"windows",width:800,height:600});
  await app.press("id:opt-in");
  expect(app.enabled("id:studio-send")).toBe(false);
  await app.press("id:studio-chat");
  await app.press("id:studio-chat-example");
  await app.press("id:studio-send");
  await app.waitUntil(()=>app.texts().includes("example"));
  expect(app.layout("id:studio-allow")).toBeNull();
});

test("Studio chat selection needs a separate one-time approval and supports denial",async()=>{
  for (const allow of [false,true]) {
    const app=await open("./StudioTask.fixture.tsx",{platform:"windows",width:800,height:600});
    await app.press("id:default");
    expect(app.enabled("id:studio-send")).toBe(false);
    await app.press("id:studio-chat");
    await app.press("id:studio-chat-example");
    await app.press("id:studio-send");
    await app.waitUntil(()=>app.texts().includes("Allow once"));
    expect(app.texts().join(" ")).toContain("resumes on send");
    expect(app.texts()).toContain("Check the HUD margins against the reference layout.");
    expect(app.texts().join(" ")).toContain("Laptop");
    await app.press(allow?"id:studio-allow":"id:studio-deny");
    await app.waitUntil(()=>app.texts().includes(allow?"example":"Cancelled"));
  }
});

test("Asset Library opens the menu's local folder and invalidates removed and disabled targets",()=>{
  const {store}=connectedStore();
  const id="kax.gear-zero-assets";
  store.daemonInfo.set({machineId:"desk"});
  const folders=[
    {projectId:"main",machineId:"desk",name:"Pond",path:"/pond"},
    {projectId:"art",machineId:"desk",name:"Art",parentProjectId:"main",path:"/art"},
    {projectId:"other",machineId:"desk",name:"Other",path:"/other"},
  ];
  store.localProjects.set(folders);
  store.openNewChatDraft("/other","desk");
  store.machinePlugins.set({desk:[{enabled:true,manifest:{id,name:"Gear Zero Assets",version:"1",contributions:[
    {kind:"editor",id:id+".editor",title:"Asset Library"},{kind:"service",id:id+".service"},
  ]}}]});
  const key=JSON.stringify(["desk","main"]);
  expect(store.assetTargets(key)).toEqual([]);
  store.settings.update(s=>({...s,installedPlugins:[id]}));
  const entries=store.assetTargets(key);
  expect(entries.map(e=>e.root)).toEqual(["/pond","/art"]);
  store.openAssets(entries[1]);
  expect(store.activeReferenceTab()?.id).toBe(entries[1].id);
  store.localProjects.set([folders[0],folders[2]]);
  expect(store.assetsCurrent(entries[1])).toBe(false);
  store.openAssets(entries[0]);
  store.openAssets(entries[1]);
  expect(store.activeReferenceTab()?.id).toBe(entries[0].id);
  store.settings.update(s=>({...s,disabledAppPlugins:[id]}));
  expect(store.assetsCurrent(entries[0])).toBe(false);
  store.settings.update(s=>({...s,disabledAppPlugins:[]}));
  store.shared.selected.set("team");
  expect(store.assetTargets(key)).toEqual([]);
});

test("Asset Library routes and cancels requests by local checkout and editor instance",async()=>{
  const tab:AssetTab={kind:"assets",id:"a",root:"/art",machineId:"desk",projectKey:"pond",version:"1",origin:"local",title:"Library"};
  const host=assetLibrary(()=>true,()=>"id");
  const pending=host.call(tab,"editor","status",{viewGeneration:1});
  const msg={type:"plugin.result",requestId:"id",pluginId:assetsId,contributionId:assetsId+".editor",instanceId:"editor",
    context:{machineId:"desk",workspacePath:"/art"},result:"wrong"};
  host.receive("relay",msg);
  host.receive("local",{...msg,instanceId:"old"});
  host.receive("local",{...msg,context:{...msg.context,workspacePath:"/other"}});
  host.receive("local",{...msg,result:"right"});
  expect(await pending).toBe("right");
  const closing=host.call(tab,"editor","status",{viewGeneration:1});
  host.cancel("editor");
  await expect(closing).rejects.toThrow("unavailable");
});

test("Asset Library project menu lists each folder only when installed",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  await app.press("id:project-menu-test");
  expect(app.layout("id:project-assets-/repo")).toBeNull();
  await app.keyboard.press("escape");
  await app.press("id:library");
  await app.press("id:project-menu-test");
  expect(app.accessibility("id:project-assets-/repo")?.name).toBe("Asset Library · /repo");
  await app.press("id:project-assets-/other");
  expect(app.texts().some(t=>t.startsWith("assets:") && t.includes("/other"))).toBe(true);
  expect(app.layout("id:project-card-edit-"+JSON.stringify(["local","test"]))).toBeNull();
});

test("Gear Zero Sync follows a background download and reopens the exact operation",async()=>{
  const app=await open("./Sync.fixture.tsx",{platform:"windows",width:900,height:600});
  await app.press("id:start");
  await app.waitFor("id:sync-toast");
  expect(app.texts()).toContain("Gear Zero Sync · Pond: Download complete: 1 added, 1 modified, 0 deleted");
  await app.press("id:sync-show");
  await app.waitUntil(()=>!app.layout("id:sync-toast"));
  await app.press("id:reopen");
  await app.waitFor("text:games/pond · download · job");
});

test("Gear Zero Sync removes notices on disable, folder removal or dismissal",async()=>{
  for(const action of ["disable","unregister","sync-dismiss"]){
    const app=await open("./Sync.fixture.tsx",{platform:"windows",width:900,height:600});
    await app.press("id:start");
    await app.waitFor("id:sync-toast");
    await app.press("id:"+action);
    expect(app.layout("id:sync-toast")).toBeNull();
  }
});

test("Gear Zero Sync cannot reopen a download as a different account",async()=>{
  const app=await open("./Sync.fixture.tsx",{platform:"windows",width:900,height:600});
  await app.press("id:start");
  await app.waitFor("id:sync-toast");
  await app.press("id:account");
  await app.press("id:sync-show");
  await app.waitUntil(()=>!app.layout("id:sync-toast"));
  await app.press("id:reopen");
  expect(app.texts()).toContain("Local workspace");
});

function studioStore(){
  const fixture=connectedStore();
  const {store}=fixture;
  const id="kax.ui-studio";
  store.settings.set({...store.settings(),installedPlugins:[id]});
  store.machinePlugins.set({a:[{enabled:true,manifest:{id,name:"UI Studio",version:"1",contributions:[
    {kind:"editor",id:id+".editor",title:"UI Studio",scope:{min:"project",max:"session"}},
    {kind:"service",id:id+".service",methods:[{name:"status",access:"read"},{name:"scene.list",access:"write"}]},
  ]}}]});
  store.openNewChatDraft("/repo","a");
  const [tab]=store.studioTargets("a");
  return {...fixture,tab,id};
}

test("Studio targets recheck chat writability and the exact checkout at dispatch",()=>{
  const {store,tab,roster,calls,relay}=studioStore();
  expect(store.studioChats(tab).map(row=>row.sessionId)).toEqual(["chat"]);
  for (const changes of [{cwd:"/repo/sub"},{mode:"pty"},{parentSessionId:"parent"},{state:"occupied"}]) {
    roster(changes);
    expect(store.studioChats(tab)).toEqual([]);
    expect(store.sendStudioTask(tab,"chat","Hello")).toBe(false);
  }
  roster({state:"dead"});
  store.shared.permissions.set({a:"read"});
  expect(store.sendStudioTask(tab,"chat","Hello")).toBe(false);
  store.shared.permissions.set({a:"write"});
  expect(store.sendStudioTask(tab,"chat","Hello")).toBe(true);
  expect(calls.filter(s=>s.includes("studio-task"))).toEqual(["relay:studio-task:chat:Hello:UI Studio"]);
  store.selectedSessionId.set("chat");
  relay.emit({type:"session.event",sessionId:"chat",requestId:"turn",sourceMachineId:"a",
    event:{kind:"error",data:{message:"Busy"}}});
  expect(store.sendFailure()?.text).toBe("Hello");
  store.resendFailed();
  expect(calls.includes("relay:Hello")).toBe(false);
});

test("Studio binds only a registered checkout and revokes it on disable or project change",()=>{
  const {store,relay,calls,tab,id}=studioStore();
  expect(tab.root).toBe("/repo");
  expect(store.studioCurrent(tab)).toBe(true);
  expect(store.studioRead(tab,"status","{}")).toBe("studio-request");
  expect(calls.at(-1)).toBe("relay:studio:a:/repo:status:{}");
  for (const method of ["scene.list","project.discover"]) {
    let denied=false;
    try {store.studioRead(tab,method,"{}");} catch {denied=true;}
    expect(denied).toBe(true);
  }
  expect(store.studioCurrent({...tab,root:"/other"})).toBe(false);
  expect(store.studioCurrent({...tab,origin:"local"})).toBe(false);
  store.settings.set({...store.settings(),disabledAppPlugins:[id]});
  expect(store.studioCurrent(tab)).toBe(false);
  store.settings.set({...store.settings(),disabledAppPlugins:[]});
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[]});
  expect(store.studioCurrent(tab)).toBe(false);
  expect(store.studioTargets("a")).toEqual([]);
});

test("draft provider checks follow the requested machine, re-arm after settlement and allow older daemons",()=>{
  const {store,relay,local,calls}=connectedStore();
  store.spawnOrigin.set("relay");
  store.spawnMachineId.set("a");
  store.spawnVendor.set("claude");
  const result=(state:string,requestId="provider-config",sourceMachineId="a")=>({
    type:"machine.providers.result",requestId,sourceMachineId,
    providers:[{vendor:"claude",profiles:[],...(state?{probe:{state,error:"Route refused"}}:{})}],
  });
  const read=(state:string)=>{
    store.readModelProfiles("relay","a",true);
    relay.emit(result(state));
  };
  read("unprobed");
  expect(store.draftProviderProblem()).toBe("Testing…");
  expect(calls).toEqual(["relay:probe:a"]);
  local.emit(result("pass","probe-1"));
  relay.emit(result("pass","probe-1","b"));
  expect(store.draftProviderProblem()).toBe("Testing…");
  relay.emit(result("unprobed","probe-1"));
  read("unprobed");
  expect(calls.length).toBe(1);
  read("pass");
  expect(store.draftProviderProblem()).toBeNull();
  read("unprobed");
  expect(calls.length).toBe(2);
  relay.emit(result("fail","probe-2"));
  expect(store.draftProviderProblem()).toContain("Route refused");
  expect(store.draftVendorProblem("codex")).toBeNull();
  read("unprobed");
  store.readModelProfiles("relay","a");
  relay.emit(result("pass"));
  relay.emit(result("fail","probe-3"));
  expect(store.draftProviderProblem()).toBeNull();
  read("future-state");
  expect(store.draftProviderProblem()).toBeNull();
  read("");
  expect(store.draftProviderProblem()).toBeNull();
  store.shared.permissions.set({a:"read"});
  read("unprobed");
  expect(calls.length).toBe(3);
  expect(store.draftProviderProblem()).toContain("write access");
  store.readModelProfiles("relay","a");
  relay.emit({type:"session.event",sessionId:"vcs",sourceMachineId:"a",requestId:"provider-config",event:{kind:"error"}});
  expect(store.draftProviderProblem()).toBeNull();
});

test("provider settings show saved active endpoint models alongside the machine catalog",async()=>{
  const app=await open("./Providers.fixture.tsx",{platform:"windows",width:1050,height:780});
  const readOnly="Your access to this machine is read-only, so its settings cannot be changed here.";
  expect(app.texts()).toContain(readOnly);
  await app.press("id:machine-settings-close-btn");
  await app.press("id:local");
  expect(app.texts().includes(readOnly)).toBe(false);
  await app.waitUntil(()=>app.texts().includes("only-at-endpoint"));
  expect(app.layout("id:hide-only-at-endpoint")).not.toBeNull();
  expect(app.texts()).toContain("Claude Sonnet");
});

test("provider endpoint notes follow the active profile and clear when the list becomes unknown",async()=>{
  const app=await open("./Providers.fixture.tsx",{platform:"windows",width:1050,height:780});
  await app.press("id:machine-settings-close-btn");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.hover("id:draft-model-claude-sonnet-id");
  await app.waitUntil(()=>app.texts().includes("sonnet[1m] → claude-sonnet-4-5 · listed by gateway, sent as sonnet[1m]"));
  await app.hover("id:draft-model-claude-custom-id");
  await app.waitUntil(()=>app.texts().includes("custom · gateway did not list this id"));
  await app.keyboard.press("escape");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.hover("id:draft-model-claude-custom-id");
  await app.waitUntil(()=>app.texts().includes("custom"));
  expect(app.texts().some(text=>text.includes("listed by gateway") || text.includes("did not list"))).toBe(false);
});

test("provider settings fold aliases on the selected machine and hide upstream ids only there",async()=>{
  const app=await open("./Providers.fixture.tsx",{platform:"windows",width:1050,height:780});
  expect(app.texts()).toContain("Remote only");
  expect(app.texts()).toContain("sonnet → claude-sonnet-4-5");
  expect(app.layout("id:hide-claude-sonnet-4-5")).toBeNull();
  expect(app.layout("id:hide-custom")).toBeNull();
  await app.press("id:hide-gateway/gpt-5");
  expect(app.texts()).toContain("Hidden (1)");
  await app.press("id:models-codex");
  expect(app.texts()).toContain("Codex local");
  expect(app.texts().includes("Hidden (1)")).toBe(false);
  await app.press("id:machine-settings-close-btn");
  await app.press("id:local");
  expect(app.texts().includes("Remote only")).toBe(false);
  await app.press("id:hide-gateway/gpt-5");
  await app.press("id:machine-settings-close-btn");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  expect(app.layout("id:draft-model-claude-gateway/gpt-5")).toBeNull();
  await app.keyboard.press("escape");
  await app.press("id:local");
  await app.press("id:restore-gateway/gpt-5");
  await app.press("id:machine-settings-close-btn");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  expect(app.layout("id:draft-model-claude-gateway/gpt-5")).not.toBeNull();
  await app.keyboard.press("escape");
  await app.press("id:composer-model-btn");
  await app.press("id:effort-models");
  expect(app.layout("id:composer-model-gateway/gpt-5")).toBeNull();
  expect(app.layout("id:composer-model-remote")).not.toBeNull();
  await app.press("id:provider-codex");
  expect(app.layout("id:composer-model-codex")).not.toBeNull();
  await app.keyboard.press("escape");
  await app.press("id:starting");
  expect(app.layout("id:hide-gateway/gpt-5")).toBeNull();
});

test("provider source filters retain the selected 1M row without inventing a default",async()=>{
  const app=await open("./Providers.fixture.tsx",{platform:"windows",width:1050,height:780});
  await app.press("id:source-cli");
  expect(app.texts().includes("Remote only")).toBe(false);
  expect(app.texts()).toContain("Claude Sonnet");
  await app.press("id:source-upstream");
  expect(app.texts().includes("Claude Sonnet")).toBe(false);
  await app.press("id:machine-settings-close-btn");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  expect(app.layout("id:draft-model-claude-gateway/gpt-5")).toBeNull();
  expect(app.layout("id:draft-model-claude-sonnet")).not.toBeNull();
  expect(app.layout("id:draft-model-claude-default")).toBeNull();
  expect(app.layout("id:draft-model-claude-custom")).not.toBeNull();
});

test("draft model families group proxy IDs after native rows and reveal the sent alias on hover",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:780,height:980});
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  expect(app.texts()).toContain("Claude models");
  expect(app.texts()).toContain("OpenAI models");
  expect(app.layout("id:draft-model-claude-gateway/gpt-5")!.y).toBeGreaterThan(app.layout("id:draft-model-claude-sonnet")!.y);
  await app.hover("id:draft-model-claude-sonnet-id");
  await app.waitUntil(()=>app.texts().includes("sonnet → claude-sonnet-4-5"));
  await app.keyboard.press("g");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("Gateway");
});

test("model picker shows the running 1M model using its base name",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:950});
  await app.press("id:stop");
  await app.press("id:running-long");
  expect(app.texts()).toContain("Base · 1M");
  await app.press("id:composer-model-btn");
  expect(app.layout("id:effort-stop-high")).not.toBeNull();
  expect(app.layout("id:effort-stop-low")).toBeNull();
  await app.press("id:effort-models");
  expect(app.layout("id:composer-model-base-1m")).not.toBeNull();
  expect(app.layout("id:composer-model-base[1m]")).toBeNull();
  expect(app.accessibility("id:composer-model-base")?.selected).toBe(true);
});

test("model picker localizes an explicit default binding missing from the catalog",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:950});
  await app.press("id:stop");
  await app.press("id:bound-default");
  expect(app.texts()).not.toContain("default");
  await app.press("id:composer-model-btn");
  await app.press("id:effort-models");
  expect(app.accessibility("id:composer-model-default")?.selected).toBe(true);
  expect(app.layout("id:composer-model-base")).not.toBeNull();
  expect(app.layout("id:composer-model-gateway/gpt-5")).not.toBeNull();
  expect(app.layout("id:composer-model-gateway/claude")).toBeNull();
  expect(app.texts()).toContain("默认");
  expect(app.texts()).not.toContain("default");
});

test("model picker keeps an unadvertised running 1M model locked beside its base",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:950});
  await app.press("id:stop");
  await app.press("id:missing-long");
  expect(app.texts()).toContain("base · 1M");
  await app.press("id:composer-model-btn");
  await app.press("id:effort-models");
  expect(app.accessibility("id:composer-model-base[1m]")?.selected).toBe(true);
  expect(app.layout("id:composer-model-default")).toBeNull();
  expect(app.layout("id:composer-model-base")).not.toBeNull();
  expect(app.layout("id:composer-model-base-1m")).toBeNull();
  await app.press("id:composer-model-base[1m]");
  expect(app.layout("id:model-rebind-confirm")).toBeNull();
});

test("live composer localizes approval details alongside the model picker",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:950});
  await app.press("id:bound-default");
  expect(app.accessibility("id:composer-attach-btn")?.name).toBe("附加文件");
  expect(app.accessibility("id:composer-permission-btn")?.name).toBe("此会话的授权方式: 需要批准");
  await app.press("id:composer-permission-btn");
  expect(app.texts()).toContain("每次工具调用都要等人批准。默认如此。");
  await app.keyboard.press("escape");
  await app.press("id:running-long");
  expect(app.accessibility("id:composer-attach-btn")?.name).toBe("ファイルを添付");
  expect(app.texts()).toContain("承認を求める");
});

test("New Chat describes the missing selection and empty prompt as the draft changes",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:920,height:880});
  await app.press("id:zh");
  await app.press("id:fresh-draft");
  const field=()=>app.accessibility("id:draft-prompt-input");
  expect(field()?.name).toBe("消息");
  expect(field()?.description).toBe("请选择供应商。");
  await app.press("id:draft-model-btn");
  await app.press("id:provider-codex");
  await app.press("id:draft-model-codex-example");
  expect(app.texts()).toContain("写一条消息来开始对话。");
  expect(field()?.description).toBe("写一条消息来开始对话。");
  await app.type("id:draft-prompt-input","ready");
  expect(app.enabled("id:spawn-submit-btn")).toBe(true);
  expect(field()?.description||"").toBe("");
  await app.hover("id:spawn-submit-btn");
  await app.waitFor("text:开始对话");
});

test("model picker follows the app language through provider, model and effort selection",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:540,height:840});
  await app.press("id:zh");
  await app.press("id:fresh-draft");
  expect(app.texts()).toContain("我们来做点什么？");
  expect(app.accessibility("id:draft-attach-btn")?.name).toBe("添加附件");
  expect(app.accessibility("id:spawn-submit-btn")?.name).toBe("开始对话");
  await app.press("id:draft-permission-btn");
  expect(app.texts()).toContain("每次工具调用都要等人批准。默认如此。");
  await app.keyboard.press("escape");
  expect(app.texts()).toContain("模型");
  expect(app.texts()).toContain("请选择供应商。");
  await app.press("id:draft-model-btn");
  expect(app.texts()).toContain("配置供应商…");
  await app.press("id:provider-gemini");
  expect(app.texts()).toContain("默认");
  await app.press("id:provider-codex");
  expect(app.layout("id:draft-model-codex-default")).toBeNull();
  await app.press("id:draft-model-codex-example");
  await app.press("id:draft-model-btn");
  expect(app.texts()).toContain("模型默认：中");
  const hoverCopy=async(id:string,label:string)=>{
    const count=()=>app.texts().filter(text=>text===label).length;
    const before=count();
    await app.hover("id:"+id);
    await app.waitUntil(()=>count()>before,{timeout:1200});
  };
  await hoverCopy("effort-reset","重置为默认");
  await hoverCopy("effort-models","Example");
  expect(app.accessibility("id:effort-slider")?.description).toBe("模型默认：中");
  await app.keyboard.press("end");
  expect(app.texts()).toContain("极致");
  expect(app.accessibility("id:effort-slider")?.description).toBe("Codex 高于“最高”的一档，适合很长很难的任务。");
  await app.press("id:effort-reset");
  expect(app.texts()).toContain("模型默认：中");
});

test("fresh draft opens providers first and needs a model choice before sending",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:540,height:840});
  await app.press("id:fresh-draft");
  await app.type("id:draft-prompt-input","Hello");
  expect(app.enabled("id:spawn-submit-btn")).toBe(false);
  expect(app.texts()).toContain("Choose a provider.");
  await app.press("id:draft-model-btn");
  expect(app.layout("id:effort-models")).toBeNull();
  expect(app.layout("id:draft-model-claude-sonnet")).toBeNull();
  await app.press("id:provider-codex");
  await app.keyboard.press("escape");
  expect(app.enabled("id:spawn-submit-btn")).toBe(false);
  await app.press("id:draft-model-btn");
  expect(app.layout("id:draft-model-codex-example")).toBeNull();
  await app.press("id:provider-codex");
  await app.press("id:draft-model-codex-example");
  expect(app.enabled("id:spawn-submit-btn")).toBe(true);
  await app.press("id:draft-model-btn");
  expect(app.texts()).toContain("The model's default: Medium");
  await app.keyboard.press("end");
  expect(app.texts()).toContain("Ultra");
});

test("draft provider rail expands over models, browses without changing the draft, then commits a pair",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:540,height:760});
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  expect(app.layout("id:draft-model-codex-example")).toBeNull();
  const left=app.layout("id:draft-model-claude-sonnet")!.x;
  expect(app.layout("id:provider-codex")!.width).toBeLessThan(40);
  await app.hover("id:provider-codex");
  await app.waitUntil(()=>app.layout("id:provider-codex")!.width>120);
  expect(app.layout("id:draft-model-claude-sonnet")!.x).toBe(left);
  await app.press("id:provider-codex");
  expect(app.layout("id:draft-model-claude-sonnet")).toBeNull();
  await app.hover("id:models-back");
  await app.waitUntil(()=>app.layout("id:provider-codex")!.width<40);
  await app.keyboard.press("escape");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  expect(app.layout("id:draft-model-claude-sonnet")).not.toBeNull();
  await app.press("id:provider-codex");
  await app.press("id:draft-model-codex-example");
  expect(app.texts()).toContain("Example");
  await app.press("id:draft-model-btn");
  expect(app.texts()).toContain("The model's default: Medium");
  await app.keyboard.press("end");
  expect(app.texts()).toContain("Ultra");
  await app.press("id:effort-models");
  await app.press("id:models-back");
  expect(app.texts()).toContain("Ultra");
  await app.press("id:effort-reset");
  expect(app.enabled("id:effort-reset")).toBe(false);
});

test("draft effort dial reserves Ultra light for the effort view and respects reduced motion",async()=>{
  for(const reducedMotion of [false,true]){
    const app=await open("./Controls.fixture.tsx",{platform:"windows",width:540,height:760,reducedMotion});
    await app.press("id:draft-model-btn");
    await app.press("id:effort-models");
    await app.press("id:provider-codex");
    await app.press("id:draft-model-codex-example");
    await app.press("id:draft-model-btn");
    const width=app.layout("id:effort-slider")!.width;
    expect(app.layout("id:effort-edge")).toBeNull();
    await app.keyboard.press("end");
    expect(app.layout("id:effort-edge")).not.toBeNull();
    expect(!!app.layout("id:effort-orbit")).toBe(!reducedMotion);
    expect(!!app.layout("id:effort-sparks")).toBe(!reducedMotion);
    await app.setColorScheme("dark");
    expect(!!app.layout("id:effort-highlight")).toBe(!reducedMotion);
    await app.setColorScheme("light");
    expect(app.layout("id:effort-highlight")).toBeNull();
    expect(app.layout("id:effort-slider")!.width).toBe(width);
    await app.press("id:effort-models");
    expect(app.layout("id:effort-edge")).toBeNull();
    expect(app.layout("id:effort-sparks")).toBeNull();
    await app.press("id:models-back");
    await app.press("id:effort-reset");
    expect(app.layout("id:effort-edge")).toBeNull();
  }
});

test("draft effort dial keeps the composer still and only changes effort with dial focus",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:780,height:900});
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.press("id:provider-codex");
  await app.press("id:draft-model-codex-example");
  const start=app.layout("id:draft-model-btn")!;
  await app.press("id:draft-model-btn");
  await app.keyboard.press("right");
  await app.keyboard.press("right");
  expect(app.texts()).toContain("Extra high");
  expect(app.layout("id:draft-model-btn")!.width).toBe(start.width);
  await app.keyboard.press("home");
  expect(app.texts()).toContain("Low");
  expect(app.layout("id:draft-model-btn")!.width).toBe(start.width);
  await app.keyboard.press("shift+tab");
  await app.keyboard.press("end");
  expect(app.texts()).toContain("Low");
  await app.keyboard.press("enter");
  expect(app.layout("id:models-back")).not.toBeNull();
});

test("draft effort dial keeps an explicitly tapped model default when switching models",async()=>{
  for(const pin of [false,true]) {
    const app=await open("./Controls.fixture.tsx",{platform:"windows",width:650,height:800});
    await app.press("id:defaults");
    await app.press("id:draft-model-btn");
    expect(app.texts()).toContain("The model's default: Medium");
    if (pin) {
      const center=app.layout("id:effort-slider")!.width/2;
      await app.touch([{id:1,actions:[{type:"down",target:"id:effort-slider",position:{x:center,y:14}},{type:"up"}]}]);
      expect(app.enabled("id:effort-reset")).toBe(false);
    }
    await app.press("id:effort-models");
    await app.press("id:draft-model-claude-alternate");
    await app.press("id:draft-model-btn");
    expect(app.texts()).toContain(pin?"Medium":"High");
    expect(app.enabled("id:effort-reset")).toBe(pin);
  }
});

test("draft effort dial distinguishes implicit default from clicking its first or only stop",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:650,height:800});
  await app.press("id:implicit");
  await app.press("id:draft-model-btn");
  await app.setColorScheme("dark");
  expect(app.layout("id:effort-highlight")).toBeNull();
  expect(app.enabled("id:effort-reset")).toBe(false);
  await app.touch([{id:1,actions:[{type:"down",target:"id:effort-slider",position:{x:14,y:14}},{type:"up"}]}]);
  expect(app.texts()).toContain("Low");
  expect(app.enabled("id:effort-reset")).toBe(true);
  await app.drag("id:effort-slider",{x:115});
  expect(app.texts()).toContain("High");
  await app.keyboard.press("home");
  expect(app.enabled("id:effort-reset")).toBe(false);
  await app.press("id:effort-models");
  await app.press("id:draft-model-claude-single");
  await app.press("id:draft-model-btn");
  await app.drag("id:effort-slider",{x:5});
  expect(app.texts()).toContain("Max");
});

test("draft model list leaves room for settings and scrolls to the last model in a short window",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:540,height:510});
  await app.press("id:large-catalog");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.setViewport(430,380);
  const rail=app.layout("id:provider-claude")!;
  const settings=app.layout("id:configure-providers")!;
  expect(settings.y+settings.height).toBeLessThan(380);
  expect(app.layout("id:models-back")!.y).toBeGreaterThan(0);
  await app.keyboard.press("end");
  const last=app.layout("id:draft-model-claude-choice-29")!;
  expect(last.y+last.height).toBeLessThan(settings.y+1);
  expect(app.layout("id:provider-claude")!.y).toBe(rail.y);
  await app.press("id:draft-model-claude-choice-29");
  expect(app.texts()).toContain("Choice 29");
});

test("draft model list distinguishes version punctuation while typing",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:540,height:760,clock:{}});
  await app.keyboard.press("f7");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  for(const key of ["v",".","2","enter"]) await app.keyboard.press(key);
  expect(app.layout("id:models-back")).toBeNull();
  expect(app.texts()).toContain("V.2");
});

test("draft model list keeps focus and the typed prefix when the machine refreshes its catalog",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:540,height:760,clock:{}});
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.keyboard.press("s");
  await app.keyboard.press("f6");
  await app.waitFor("id:draft-model-claude-latest");
  // "so" keeps Sonnet, but "o" on its own would move to Opus.
  await app.keyboard.press("o");
  await app.keyboard.press("enter");
  expect(app.layout("id:configure-providers")).toBeNull();
  expect(app.texts()).toContain("Sonnet");
});

test("draft model list uses one Tab stop including models with a 1M chip",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:540,height:760});
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.keyboard.press("s");
  await app.keyboard.press("tab");
  await app.keyboard.press("f6");
  await app.waitFor("id:draft-model-claude-latest");
  await app.keyboard.press("right");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("Opened provider settings");
});

test("draft model list restores keyboard control when hovering the same row after Tab",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:540,height:760});
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.keyboard.press("s");
  await app.keyboard.press("tab");
  await app.hover("id:draft-model-claude-sonnet");
  await app.keyboard.press("right");
  expect(app.texts()).toContain("Sonnet · 1M");
});

test("draft model list Shift Tab returns to the highlighted model",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:540,height:760});
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.keyboard.press("s");
  await app.keyboard.press("tab");
  await app.keyboard.press("shift+tab");
  await app.keyboard.press("enter");
  expect(app.layout("id:effort-models")).toBeNull();
  expect(app.layout("id:configure-providers")).toBeNull();
  expect(app.texts()).toContain("Sonnet");
});

test("draft model typeahead and context keys choose only advertised 1M variants",async()=>{
  const app = await open("./Controls.fixture.tsx",{platform:"windows",width:430,height:800});
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  expect(app.layout("id:draft-model-claude-sonnet[1m]")).toBeNull();
  expect(app.texts()).toContain("Opus");
  await app.keyboard.press("o");
  await app.hover("id:draft-model-claude-sonnet-1m");
  await app.waitUntil(()=>app.texts().includes("Sonnet with 1M context"),{timeout:1200});
  expect(app.accessibility("id:draft-model-claude-sonnet")?.description).toContain("press Right arrow to use it");
  await app.keyboard.press("right");
  expect(app.texts()).toContain("Sonnet · 1M");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  expect(app.accessibility("id:draft-model-claude-sonnet")?.description).toContain("press Left arrow to turn it off");
  await app.hover("id:draft-model-claude-sonnet-id");
  await app.waitUntil(()=>app.texts().includes("sonnet[1m] → claude-sonnet-4-5[1m]"),{timeout:1200});
  await app.keyboard.press("left");
  expect(app.texts()).toContain("Sonnet");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.press("id:draft-model-claude-sonnet-1m");
  expect(app.texts()).toContain("Sonnet · 1M");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.keyboard.press("o");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("Opus · 1M");
});

test("approval picker keeps a newer daemon's unknown approval mode visible",async()=>{
  const app=await open("./SessionViews.fixture.tsx",{platform:"windows",width:960,height:740});
  await app.press("id:future-mode");
  expect(app.texts()).toContain("Unknown (future)");
  await app.press("id:composer-permission-btn");
  expect(app.texts()).toContain("This session is in a mode this version of KAX does not know about.");
  expect(app.enabled("id:composer-permission-plan")).toBe(false);
  expect(app.enabled("id:composer-permission-auto")).toBe(false);
  expect(app.texts()).toContain("Antigravity has no reviewer that can approve for you.");
  await app.press("id:composer-permission-ask");
  expect(app.texts()).toContain("Ask for approval");
  expect(app.texts().includes("Unknown (future)")).toBe(false);
});

test("approval picker explains Full access and disables Plan only after switching to Codex",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:430,height:800});
  await app.press("id:draft-permission-btn");
  expect(app.texts()).toContain("Every tool call runs immediately. Nobody is asked, including you.");
  expect(app.enabled("id:draft-permission-plan")).toBe(true);
  await app.press("id:draft-permission-bypass");
  expect(app.texts()).toContain("Full access");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.press("id:provider-codex");
  await app.press("id:draft-model-codex-example");
  await app.press("id:draft-permission-btn");
  expect(app.enabled("id:draft-permission-plan")).toBe(false);
  expect(app.texts()).toContain("Codex has no plan mode.");
});

test("draft slash pricing ignores the wrong machine and a previous provider",async()=>{
  const {store,relay}=connectedStore();
  const requests:string[]=[];
  Object.assign(relay,{listCommands:(machine:string,vendor:string,cwd:string)=>{
    requests.push(machine+":"+vendor+":"+cwd);
    return "list-"+requests.length;
  }});
  store.openNewChatDraft("/repo","a",undefined,"relay");
  await Promise.resolve();
  expect(requests.length).toBe(0);
  expect(store.draftCommandModels()).toEqual([]);
  const old=store.spawnVendor();
  const vendor=old==="codex"?"claude":"codex";
  store.spawnVendor.set(vendor);
  await Promise.resolve();
  expect(requests.at(-1)).toBe("a:"+vendor+":/repo");
  const answer={type:"commands.list.result",sourceMachineId:"a",requestId:"list-"+requests.length,
    vendor,cwd:"/repo",commands:[{name:"example",source:"vendor"}]};
  relay.emit({...answer,sourceMachineId:"b"});
  relay.emit({...answer,vendor:old});
  expect(store.draftCommands().some(c=>c.name==="example")).toBe(false);
  relay.emit(answer);
  expect(store.draftCommands().map(c=>c.name)).toEqual(["example"]);
  store.spawnVendor.set(old);
  expect(store.draftCommands().some(c=>c.name==="example")).toBe(false);
});

test("draft slash passes a loop to the confirmed new session without sending a prompt",async()=>{
  const {store,relay,summary,calls}=connectedStore();
  Object.assign(relay,{setLoop:(id:string,prompt:string,seconds:number)=>calls.push([id,prompt,seconds].join(":"))});
  store.openNewChatDraft("/repo","a",undefined,"relay");
  store.spawnVendor.set("claude");
  store.draftText.set("/loop 5m check tests");
  await store.spawnNewSession();
  expect(calls).toEqual(["relay:spawn"]);
  relay.emit({type:"session.lifecycle",change:"created",sourceMachineId:"a",requestId:"start",
    sessionId:"new",summary:{...summary,sessionId:"new"}});
  expect(calls).toContain("new:check tests:300");
  expect(calls.some(c=>c.includes("input"))).toBe(false);
});

test("draft slash changes model without starting a chat and keeps session-only commands editable",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:720,height:820});
  await app.paste("id:draft-prompt-input",{text:"/mod"});
  expect(app.texts()).toContain("1 command available");
  await app.press("id:slash-cmd-model");
  await app.press("id:slash-cmd-sonnet");
  await app.press("id:spawn-submit-btn");
  expect(app.value("id:draft-prompt-input")).toBe("");
  expect(app.texts()).toContain("Sonnet");
  await app.paste("id:draft-prompt-input",{text:"/diff"});
  await app.keyboard.press("escape");
  await app.press("id:spawn-submit-btn");
  expect(app.texts()).toContain("/diff is not available here.");
  expect(app.value("id:draft-prompt-input")).toBe("/diff");
});

test("content menu never copies a selected password",async()=>{
  const app=await registrationForm("verify.old.invalid");
  await app.type("id:join-password","secret");
  await app.rightClick("id:join-password");
  await app.chooseMenuItem("Select All");
  await app.rightClick("id:join-password");
  expect(app.menu()?.find(row=>row.label==="Copy")?.disabled).toBe(true);
  await app.closeMenu();
});

test("content menu copy stays inside the requested fence",async()=>{
  const app=await open("./Reply.fixture.tsx",{platform:"windows",width:1000,height:1200});
  await app.rightClick("id:fence-text-1");
  await app.chooseMenuItem("Copy");
  await app.waitUntil(()=>app.clipboard()==="pwd\npwd");
});

test("content menu copies a selection and pastes into the new chat field",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:800,height:900});
  const field="id:draft-prompt-input";
  await app.paste(field,{text:"Keep this"});
  await app.rightClick(field);
  expect(app.menu()?.find(row=>row.label==="Copy")?.disabled).toBe(true);
  await app.chooseMenuItem("Select All");
  await app.rightClick(field);
  await app.chooseMenuItem("Copy");
  await app.waitUntil(()=>app.clipboard()==="Keep this");
  await app.keyboard.press("end");
  await app.rightClick(field);
  await app.chooseMenuItem("Paste");
  await app.waitUntil(()=>app.value(field)==="Keep thisKeep this");
});

test("draft controls fit the narrow column and select provider with model", async () => {
  const app = await open("./Controls.fixture.tsx", { platform: "windows", width: 430, height: 800 });
  const card = app.layout("id:draft-card")!;
  expect([card.width, card.height]).toEqual([382, 156]);
  expect(app.layout("id:draft-folder-btn")!.y < app.layout("id:draft-prompt-input")!.y).toBe(true);
  expect(app.layout("id:draft-model-btn")!.y).toBe(app.layout("id:spawn-submit-btn")!.y);
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.press("id:provider-codex");
  await app.press("id:draft-model-codex-example");
  expect(app.texts()).toContain("Example");
});

test("checkout refresh follows folder moves across hosts and ignores superseded trees",async()=>{
  const folder=(machineId:string,daemonProjectId="d")=>({machineId,daemonProjectId,path:"/repo",checkoutId:"c"});
  const tree=(checkouts:ReturnType<typeof folder>[],name="App")=>JSON.stringify({workspaces:[
    {workspaceId:"team",name:"Team",role:"member",projects:[{projectId:"p",name,checkouts}]},
  ]});
  let reply=Promise.resolve(tree([]));
  let lists=0;
  const shared=sharedProjectStore({
    relayUrl:null,orgTree:()=>reply,refreshSessions:()=>{if(++lists===4) throw Error("Offline");},
  } as unknown as RelayFleetClient,()=>[]);
  await shared.refresh();
  reply=Promise.resolve(tree([folder("east")]));
  await shared.refresh();
  expect(lists).toBe(1);
  reply=Promise.resolve(tree([folder("east")],"Renamed"));
  await shared.refresh();
  expect(lists).toBe(1);
  let finish!:(value:string)=>void;
  reply=new Promise<string>(resolve=>{finish=resolve;});
  const stale=shared.refresh();
  reply=Promise.resolve(tree([folder("west")]));
  await shared.refresh();
  finish(tree([]));
  await stale;
  expect(lists).toBe(2);
  expect(shared.workspaces()[0].projects[0].checkouts[0].machineId).toBe("west");
  reply=Promise.resolve(tree([folder("west","replacement")]));
  await shared.refresh();
  expect(lists).toBe(3);
  reply=Promise.resolve(tree([]));
  await shared.refresh();
  expect(lists).toBe(4);
  expect(shared.error()).toContain("Offline");
  shared.clear(true);
  await shared.refresh();
  expect(lists).toBe(5);
  expect(shared.error()).toBe("");
  shared.clear();
  reply=Promise.resolve(tree([folder("east")]));
  await shared.refresh();
  expect(lists).toBe(5);
});

test("checkout waits for the targeted daemon, deduplicates retries and cancels on disconnect", async () => {
  const calls: string[] = [];
  let requestId = "";
  let workspaceId="w";
  const workspace = { workspaceId:"w", name:"Team", role:"member", projects:[] };
  const shared = sharedProjectStore({
    machineAccess:async () => JSON.stringify([{machineId:"a",permission:"write"}]), deleteCheckout:async () => "", unregisterFolder:async () => {},
    relayUserId:"me",relayUrl:null,updateWorkspace:async()=>"",
    workspaceMembers:async () => "[]", projectMembers:async () => "[]", renameOrgProject:async () => "",
    deleteOrgProject:async () => "",setProjectRole:async () => "",transferProjectOwnership:async () => "",
    orgTree: async () => JSON.stringify({workspaces:[workspace]}),
    createOrgProject: async (workspaceId, name) => JSON.stringify({workspaceId,name,projectId:"p"}),
    registerFolder: (machine, path, id) => { requestId = id; calls.push(machine + path); },
    createCheckout: async (projectId, machineId, path, daemonProjectId) => {
      calls.push(daemonProjectId);
      return JSON.stringify({projectId,machineId,path,daemonProjectId,checkoutId:"c"});
    },
    refreshSessions: () => { throw new Error("disconnected after save"); },
  }, () => [{machineId:"a",workspaceId,name:"Alpha",online:true,capabilities:[]}]);
  await shared.refresh();
  await shared.loadAccess();
  const id = await shared.create("w","My App");
  const first = shared.add("w",id,"a","/app");
  const ack = (machineId:string) => shared.settle({requestId,sourceMachineId:machineId,type:"project.lifecycle",change:"added",
    project:{machineId,path:"/app",projectId:"daemon-" + machineId}});
  shared.settle({requestId,sourceMachineId:"b",type:"session.event",event:{kind:"error"}});
  ack("b");
  ack("a");
  await first;
  const retry = shared.add("w",id,"a","/app");
  ack("a");
  await retry;
  const changed = shared.add("w",id,"a","/moved").catch(err=>String(err));
  workspaceId="another";
  ack("a");
  expect(await changed).toContain("outside this workspace");
  workspaceId="w";
  const cancelled = shared.add("w",id,"a","/other").catch(err => String(err));
  shared.clear();
  ack("a");
  expect(await cancelled).toContain("disconnected");
  expect(calls.join(",")).toBe("a/app,daemon-a,a/moved,a/other");
});

test("idle cleanup freezes selection, withdraws dirty rows, skips HEAD deletion and keeps refusals", async () => {
  const app = await open("./Idle.fixture.tsx", {platform:"windows",width:1100,height:900});
  expect(app.texts().join(" ")).toContain("Idle worktrees on this machine: 4.");
  await app.press("id:review-idle");
  expect(app.texts()).toContain("Remove 4 (4.0 MB)…");
  await app.press("id:idle-keep");
  await app.press("id:idle-review");
  expect(app.texts()).toContain("Delete 3");
  await app.press("id:idle-submit");
  await app.wait(100);
  expect(app.texts()).toContain("Removed 1.");
  expect(app.texts()).toContain("Branch now in use");
  expect(app.texts()).toContain("This worktree is no longer idle.");
  await app.press("id:idle-close");
  expect(app.texts()).toContain("head:false,refused:true");
});

test("Home keeps the frozen idle cleanup selection through a language change",async()=>{
  const app=await open("./Idle.fixture.tsx",{platform:"windows",width:1050,height:820});
  await app.press("id:review-idle");
  await app.press("id:idle-keep");
  await app.press("id:idle-review");
  await app.keyboard.press("f6");
  expect(app.texts()).toContain("\u5220\u9664 3 \u4e2a");
  expect(app.texts()).toContain("\u6e05\u7406\u95f2\u7f6e\u5de5\u4f5c\u6811");
  await app.press("id:idle-close");
  await app.press("id:idle-close");
  expect(app.texts()).toContain("\u67e5\u770b\u95f2\u7f6e\u5de5\u4f5c\u6811\u2026");
  expect(app.texts()).toContain("\u81ea\u52a8\u6ce8\u518c");
});

test("removing the last idle worktree leaves the cleanup result available until dismissed",async()=>{
  const app=await open("./Idle.fixture.tsx",{platform:"windows",width:1050,height:820});
  await app.press("id:review-idle");
  await app.keyboard.press("f7");
  await app.press("id:idle-review");
  await app.press("id:idle-submit");
  await app.waitUntil(()=>app.texts().includes("Removed 1."));
  expect(app.layout("id:review-idle")).toBeNull();
  await app.press("id:idle-close");
  expect(app.texts()).toContain("last:true");
});

test("a read-only machine blocks edits and a failed relay retraction reports the completed daemon change", async () => {
  const writes:string[] = [];
  let permission = "read";
  let currentTree = "";
  const shared = sharedProjectStore({
    relayUserId:"owner",relayUrl:null,updateWorkspace:async()=>"",
    workspaceMembers:async () => "[]", projectMembers:async () => "[]",
    renameOrgProject:async () => "", deleteOrgProject:async () => "",
    setProjectRole:async () => "", transferProjectOwnership:async () => "",
    machineAccess:async () => JSON.stringify([{machineId:"m",permission}]),
    orgTree:async () => currentTree,createOrgProject:async () => "",createCheckout:async () => "",
    registerFolder:() => {},refreshSessions:() => {},
    unregisterFolder:async (machine,id) => { writes.push(machine + ":" + id); },
    deleteCheckout:async id => { writes.push(id); if (writes.length === 2) throw new Error("relay offline"); return ""; },
  },() => [{machineId:"m",name:"Machine",online:true,capabilities:[]}]);
  const createdAt = "2026-12-01T00:00:00Z";
  shared.workspaces.set([{workspaceId:"w",name:"Studio",role:"owner",projects:[
    {projectId:"p",workspaceId:"w",createdAt,name:"Example",checkouts:[
      {checkoutId:"c",projectId:"p",machineId:"m",daemonProjectId:"d",path:"/app",createdAt},
    ]},
  ]}]);
  currentTree = JSON.stringify({workspaces:shared.workspaces()});
  shared.selected.set("w");
  const editor = shared.edit("w","p");
  await editor.load();
  expect(await editor.detach("c",true).catch(String)).toContain("no longer writable");
  expect(writes.length).toBe(0);
  permission = "write";
  await editor.load();
  expect(await editor.detach("c",true).catch(String)).toContain("Removed from the machine");
  expect(writes.join(",")).toBe("m:d,c");
  expect(shared.workspaces()[0].projects[0].checkouts.length).toBe(1);
  await editor.detach("c",true);
  expect(writes.join(",")).toBe("m:d,c,c");
  expect(shared.workspaces()[0].projects[0].checkouts.length).toBe(0);
});

test("local import warns about existing sharing even with remote features off",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:900});
  await app.press("id:manage");
  await app.press("id:import");
  const warning="If this machine is shared with a workspace, chats in imported folders can be seen there.";
  expect(app.texts().includes(warning)).toBe(false);
  await app.press("id:enroll");
  expect(app.texts()).toContain(warning);
});

test("local import blocks repeated presses and stops the queue on a workspace switch",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:900});
  await app.press("id:manage");
  await app.press("id:import");
  await app.press("id:import-all");
  await app.press("id:import-selected");
  await app.waitUntil(()=>app.texts().includes("Submitted: Alpha"));
  expect(app.enabled("id:import-selected")).toBe(false);
  expect(app.enabled("id:import-auto")).toBe(false);
  expect(app.enabled("id:import-folder-1")).toBe(false);
  const second = await app.press("id:import-selected").then(()=>"pressed",err=>String(err));
  expect(second.includes("disabled")).toBe(true);
  await app.press("id:start");
  await app.press("id:complete");
  await app.wait(80);
  expect(app.texts()).toContain("Submitted: Alpha");
  expect(app.layout("id:import-all")).toBeNull();
});

test("reopening import cannot continue an abandoned multi-folder operation", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:1100,height:900});
  await app.press("id:manage");
  await app.press("id:import");
  await app.press("Select all folders");
  await app.press("id:import-selected");
  await app.press("id:manage");
  await app.press("id:import");
  await app.press("id:complete");
  await app.wait(50);
  expect(app.texts()).toContain("C:/work/Beta");
  expect(app.texts().includes("Alpha,Beta")).toBe(false);
});

test("a folder withdrawn while registering another never reaches the daemon", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:1100,height:900});
  await app.press("id:manage");
  await app.press("id:import");
  await app.press("Select all folders");
  await app.press("id:import-selected");
  await app.press("id:withdraw");
  await app.wait(50);
  expect(app.texts()).toContain("Not added: C:/work/Beta (This folder is no longer available to import.)");
  expect(app.texts().includes("Alpha,Beta")).toBe(false);
});

test("import selection includes later discoveries, preserves exclusions and stays on the selected machine",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:900});
  await app.press("id:manage");
  await app.press("id:import");
  await app.press("Select all folders");
  await app.press("id:import-folder-1");
  await app.press("id:discover");
  expect(app.accessibility("id:import-all")?.checked).toBe("mixed");
  expect(app.texts()).toContain("Import selected folders (2)");
  await app.press("id:import-folder-1");
  expect(app.texts()).toContain("Import selected folders (3)");
  await app.press("id:replace-host");
  expect(app.texts()).toContain("Import selected folders (0)");
  await app.press("id:replace-host");
  expect(app.texts()).toContain("Import selected folders (0)");
});

test("a partial import keeps the failed folder selected and reports the successful one", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:1100,height:900});
  await app.press("id:manage");
  await app.press("id:import");
  await app.press("Select all folders");
  await app.press("id:fail-next");
  await app.press("id:import-selected");
  await app.press("id:complete");
  await app.wait(50);
  expect(app.texts()).toContain("Not added: C:/work/Alpha (Folder unavailable)");
  expect(app.texts()).toContain("Imported folders: 1");
  expect(app.texts()).toContain("Added 1 project.");
  expect(app.texts()).toContain("Import selected folders (1)");
});

test("Auto register hides manual choices and restores them without selecting new folders", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:1100,height:900});
  await app.press("id:manage");
  await app.press("id:import");
  await app.press("id:import-folder-0");
  expect(app.texts()).toContain("Import selected folders (1)");
  await app.press("id:import-auto");
  expect(app.texts().includes("Select all folders")).toBe(false);
  await app.press("id:import-auto");
  expect(app.texts()).toContain("Import selected folders (1)");
});

test("shared workspaces cannot expose the local import list or auto registration switch", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:1100,height:900});
  await app.press("id:existing-projects");
  await app.press("id:import");
  expect(app.texts().includes("Auto register")).toBe(false);
  expect(app.texts().includes("C:/work/Alpha")).toBe(false);
  expect(app.texts()).toContain("Importing local folders is available in your local workspace. A shared workspace keeps its own projects.");
});

test("project pages follow the language across the list, edit tooltip and machine folders", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:1100,height:900});
  await app.press("id:existing-projects");
  await app.press("id:zh-project");
  expect(app.texts().filter(text=>text==="项目").length).toBe(2);
  expect(app.texts()).toContain("2 个项目");
  expect(app.texts()).toContain("添加项目");
  expect(app.texts()).toContain("2 个位置 · 2 个对话");
  await app.hover("id:edit-q");
  await app.wait(650);
  expect(app.texts()).toContain("编辑 Existing");
  await app.press("id:edit-q");
  expect(app.texts()).toContain("重命名");
  expect(app.texts()).toContain("转移所有权");
  await app.press("id:project-nav-Permissions");
  expect(app.texts()).toContain("工作区角色（成员）");
  await app.press("id:project-nav-Folders");
  expect(app.texts()).toContain("在 Alpha 上");
  expect(app.texts()).toContain("在其他机器上");
  expect(app.texts()).toContain("Beta");
});

test("viewers can inspect projects across machines but cannot start project creation", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:1100,height:900});
  await app.press("id:existing-projects");
  await app.press("id:viewer");
  expect(app.texts().includes("Add project")).toBe(false);
  expect(app.texts()).toContain("2 locations · 2 chats");
  await app.press("id:project-card-Existing");
  expect(app.texts()).toContain("Rename");
});

test("moving a shared folder asks before changing the relay and leaves other machines alone", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:1100,height:900});
  await app.press("id:existing-projects");
  await app.press("id:edit-p");
  await app.press("id:project-nav-Folders");
  await app.type("id:project-path","/app");
  await app.press("id:stage-folder");
  await app.wait(60);
  expect(app.texts()).toContain("Move this folder?");
  await app.press("id:decline-move");
  await app.press("id:stage-folder");
  await app.wait(60);
  await app.press("id:accept-move");
  await app.wait(60);
  expect(app.texts()).toContain("unfile:a,attach:p:a:da");
  expect(app.texts()).toContain("On Alpha");
  expect(app.texts()).toContain("/app");
});

test("project folder already attached on the selected machine does not report a new add", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:930,height:850});
  await app.press("id:existing-projects");
  await app.press("id:edit-q");
  await app.press("id:project-nav-Folders");
  await app.wait(60);
  await app.type("id:project-path","/app");
  await app.press("id:stage-folder");
  await app.wait(60);
  expect(app.texts()).toContain("/app is already in Existing.");
  expect(app.texts().filter(t=>t==="/app").length).toBe(2);
});

test("project folder registered at its repository root stays open until Done without resubmission",async()=>{
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:930,height:850});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.type("id:project-path","C:/Repo/src");
  await app.press("id:projects-submit");
  await app.wait(50);
  expect(app.texts()).toContain("Registered Repo (C:/Repo), the repository that contains C:/Repo/src.");
  expect(app.enabled("id:projects-submit")).toBe(false);
  expect(app.texts()).toContain("Done");
  await app.press("id:projects-finish");
  await app.wait(50);
  expect(app.texts()).toContain("Submitted: Repo");
  expect(app.layout("id:edit-Repo")).not.toBeNull();
  await app.press("id:edit-Repo");
  await app.press("id:project-nav-Folders");
  await app.type("id:project-path","C:/Repo/src");
  await app.press("id:stage-folder");
  await app.wait(40);
  expect(app.texts()).toContain("C:/Repo/src is already in Repo.");
  expect(app.value("id:project-path")).toBe("");
  expect(app.texts()).toContain("Submitted: Repo");
});

test("project folders respect the selected machine even if its roster arrives after opening", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:930,height:850});
  await app.press("id:existing-projects");
  await app.press("id:late-roster");
  await app.press("id:edit-q");
  await app.press("id:project-nav-Folders");
  expect(app.layout("id:remove-checkout-a")).toBeNull();
  await app.wait(650);
  expect(app.texts()).toContain("On Beta");
  expect(app.layout("id:remove-checkout-a")).toBeNull();
  expect(app.enabled("id:remove-checkout-b")).toBe(true);
});

for(const route of ["shared","existing-projects"]) test("project machine picker excludes machines assigned elsewhere: "+route,async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:980,height:980});
  await app.press("id:"+route);
  await app.press("id:scope-beta");
  if(route==="existing-projects") {
    await app.press("id:edit-q");
    await app.press("id:project-nav-Folders");
  }
  await app.press("id:project-machine");
  expect(app.layout("id:project-machine-a")).not.toBeNull();
  expect(app.layout("id:project-machine-b")).toBeNull();
});

test("project folders open on the bound machine before allowing an explicit change",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:980,height:980});
  await app.press("id:existing-projects");
  await app.press("id:enroll");
  await app.press("id:browse-beta");
  await app.press("id:edit-q");
  await app.press("id:project-nav-Folders");
  expect(app.texts()).toContain("On Alpha");
  expect(app.layout("id:remove-checkout-b")).toBeNull();
  await app.press("id:project-machine");
  await app.press("id:project-machine-b");
  expect(app.texts()).toContain("On Beta");
  expect(app.layout("id:remove-checkout-a")).toBeNull();
});

test("project folders keep the bound target when the roster arrives late or offline",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:980,height:980});
  await app.press("id:existing-projects");
  await app.press("id:enroll");
  await app.press("id:browse-beta");
  await app.press("id:late-roster");
  await app.press("id:offline-soon");
  await app.press("id:edit-q");
  await app.press("id:project-nav-Folders");
  await app.waitUntil(()=>app.texts().includes("offline") && app.texts().includes("Beta"));
  expect(app.layout("id:remove-checkout-b")).toBeNull();
  expect(app.enabled("id:project-browse")).toBe(false);
  await app.press("id:project-machine");
  await app.press("id:project-machine-b");
  expect(app.enabled("id:remove-checkout-b")).toBe(true);
});

test("project folders stay visible when the selected machine disconnects without retargeting edits", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:930,height:850});
  await app.press("id:existing-projects");
  await app.press("id:offline-soon");
  await app.press("id:edit-q");
  await app.press("id:project-nav-Folders");
  await app.wait(60);
  await app.type("id:project-path","/local-only");
  await app.wait(650);
  expect(app.texts()).toContain("offline");
  expect(app.texts()).toContain("On Alpha");
  expect(app.texts().includes("No machine available")).toBe(false);
  expect(app.value("id:project-path")).toBe("/local-only");
  expect(app.texts().filter(t=>t==="/app").length).toBe(2);
  expect(app.layout("id:remove-checkout-a")).toBeNull();
  expect(app.layout("id:remove-checkout-b")).toBeNull();
  expect(app.enabled("id:stage-folder")).toBe(false);
  await app.press("id:project-machine");
  await app.press("id:project-machine-b");
  expect(app.value("id:project-path")).toBe("");
  expect(app.enabled("id:remove-checkout-b")).toBe(true);
});

test("unfile keeps the registration; removal waits for its machine then retracts only its checkout", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:1100,height:900});
  await app.press("id:existing-projects");
  await app.press("id:edit-q");
  await app.press("id:project-nav-Folders");
  await app.wait(60);
  expect(app.texts()).toContain("On Alpha");
  expect(app.texts()).toContain("On other machines");
  expect(app.texts().filter(t=>t==="/app").length).toBe(2);
  expect(app.layout("id:remove-checkout-b")).toBeNull();
  await app.press("id:unfile-checkout-a");
  await app.wait(60);
  expect(app.texts()).toContain("unfile:a");
  await app.press("id:project-machine");
  await app.press("id:project-machine-b");
  expect(app.texts()).toContain("On Beta");
  expect(app.texts()).toContain("This project has no folders on any other machine.");
  await app.press("id:remove-checkout-b");
  await app.wait(60);
  expect(app.texts()).toContain("unfile:a,remove:b:db,unfile:b");
  expect(app.texts()).toContain("0 locations · 0 chats");
});

test("project folder Browse ignores stale local results and Enter only stages the typed path",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.press("id:project-browse");
  await app.press("id:replace-host");
  await app.press("id:replace-host");
  await app.press("id:complete");
  await app.waitUntil(()=>app.texts().includes("settled"));
  expect(app.texts().includes("C:/Picked")).toBe(false);
  await app.press("id:project-browse");
  await app.press("id:fail-next");
  await app.press("id:replace-host");
  await app.press("id:complete");
  await app.waitUntil(()=>app.texts().includes("settled,settled"));
  expect(app.texts().some(text=>text.includes("Picker error"))).toBe(false);
  await app.press("id:project-browse");
  await app.press("id:complete");
  await app.waitUntil(()=>app.texts().includes("C:/Picked"));
  await app.type("id:project-path","C:/Second");
  await app.keyboard.press("enter");
  expect(app.layout("id:unstage-1")).not.toBeNull();
  expect(app.value("id:project-path")).toBe("");
  expect(app.layout("id:projects-submit")).not.toBeNull();
});

test("path picker expands directories in file mode and confirms only a focused file with Enter",async()=>{
  const app=await open("./Picker.fixture.tsx",{platform:"windows",width:980,height:740});
  await app.waitFor("id:open-dir-tools");
  expect(app.layout("id:open-dir-.private")).toBeNull();
  await app.press("id:open-dir-tools");
  expect(app.enabled("id:select-file")).toBe(false);
  expect(app.layout("id:select-file-node")).toBeNull();
  await app.keyboard.press("enter");
  await app.waitFor("id:select-file-node");
  expect(app.layout("id:select-file-hello.ts")).not.toBeNull();
  await app.keyboard.press("down");
  expect(app.value("id:picker-path")).toBe("/home/test/tools/node");
  await app.press("id:toggle-dir-tools");
  expect(app.enabled("id:select-file")).toBe(false);
  await app.press("id:toggle-dir-tools");
  await app.waitFor("id:select-file-node");
  await app.press("id:select-file-node");
  await app.keyboard.press("enter");
  await app.waitUntil(()=>app.texts().includes("/home/test/tools/node"));
});

test("path picker ignores a late listing after collapse and Space does not confirm a file",async()=>{
  const app=await open("./Picker.fixture.tsx",{platform:"windows",width:980,height:740});
  await app.waitFor("id:open-dir-tools");
  await app.press("id:toggle-dir-tools");
  await app.press("id:toggle-dir-tools");
  await app.wait(250);
  expect(app.layout("id:select-file-node")).toBeNull();
  await app.press("id:select-file-hello.ts");
  await app.keyboard.press("space");
  expect(app.enabled("id:select-file")).toBe(true);
});

test("path picker preserves edits during a slow listing and requires explicit file confirmation", async()=>{
  const app=await open("./Picker.fixture.tsx",{platform:"windows",width:980,height:740,clock:{}});
  await app.waitFor("id:picker-path");
  await app.type("id:picker-path","/repo/hello.ts");
  expect(app.enabled("id:picker-go")).toBe(false);
  await app.wait(500);
  await app.waitFor("id:select-file-hello.ts");
  expect(app.value("id:picker-path")).toBe("/repo/hello.ts");
  expect(app.texts()).toContain("Some entries in /home/test were not listed.");
  expect(app.enabled("id:select-file")).toBe(false);
  await app.press("id:picker-go");
  await app.waitUntil(()=>app.texts().includes("Selecting /repo/hello.ts"));
  await app.press("id:select-file");
  expect(app.texts()).toContain("/repo/hello.ts");
});

test("path picker preserves Windows drive roots and never lists a bare server",()=>{
  expect(fileTarget("C:\\node.exe")?.parent).toBe("C:\\");
  expect(fileTarget("\\\\?\\C:\\node.exe")?.parent).toBe("\\\\?\\C:\\");
  expect(fileTarget("\\\\server\\share")).toBe(undefined);
  expect(fileTarget("\\\\?\\UNC\\server\\share")).toBe(undefined);
  expect(fileTarget("\\\\server\\share\\bin.exe")?.parent).toBe("\\\\server\\share");
  expect(fileTarget("/bin\\file","posix")?.name).toBe("bin\\file");
});

test("path picker cancels a lookup when a different account takes over",async()=>{
  const app=await open("./Picker.fixture.tsx",{platform:"windows",width:980,height:740});
  await app.type("id:picker-path","/other");
  await app.waitFor("id:select-file-hello.ts");
  await app.press("id:picker-go");
  await app.waitUntil(()=>app.texts().includes("Cancelled"));
});

test("remote Browse stages the selected folder on its machine without registering it until Create", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:1100,height:900});
  await app.press("id:shared");
  await app.type("id:new-project-name","Example");
  await app.press("id:project-machine");
  await app.press("id:project-machine-b");
  await app.press("id:project-browse");
  await app.wait(50);
  expect(app.texts()).toContain("Browse Beta");
  await app.press("id:open-dir-code");
  await app.wait(50);
  await app.press("id:select-folder");
  expect(app.texts()).toContain("/b/code");
  expect(app.texts().includes("create:Example")).toBe(false);
  await app.press("id:projects-submit");
  await app.wait(50);
  expect(app.texts()).toContain("create:Example,b:/b/code");
});

test("sidebar date filters explain hidden registered chats and Show all restores them",async()=>{
  const app=await open("./View.fixture.tsx",{platform:"windows",width:1100,height:920});
  await app.press("id:view-window-7d");
  await app.press("id:pending");
  expect(app.texts()).toContain("Reading conversations...");
  expect(app.layout("id:show-all-chats")).toBeNull();
  await app.press("id:older");
  expect(app.texts()).toContain("No sessions in the last 7 days");
  await app.press("id:show-all-chats");
  expect(app.texts()).toContain("Session 12");
  expect(app.layout("id:show-all-chats")).toBeNull();
  await app.press("id:mixed");
  expect(app.texts().some(s=>s.endsWith(" · No sessions in the last month"))).toBe(true);
  await app.press("id:show-all-chats");
  expect(app.texts()).toContain("all/all/7d");
  expect(app.texts()).toContain("Old remote");
});

test("sidebar hover prioritizes the branch origin and handles unknown programs",async()=>{
  const app=await open("./View.fixture.tsx",{platform:"windows",width:1100,height:920});
  for (const [id,line] of [
    "Branched in KAX from Fix Login",
    "Branched in KAX from another chat",
    "Started from: another program (Editor)",
    "Started from: another program",
  ].entries()) {
    await app.hover("id:session-row-id"+id);
    await app.waitFor("id:session-card-id"+id);
    expect(app.texts()).toContain(line);
  }
});

test("sidebar hover strips provider credentials, query and fragment",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:1100,height:900});
  await app.hover("id:session-row-fixture");
  expect(app.texts()).toContain("vendor/large-reasoning-model-with-a-long-name");
  expect(app.texts()).toContain("https://proxy.test/v1");
  expect(app.texts()).toContain("worker-west-0135");
  await app.keyboard.press("f8");
  expect(app.texts()).toContain("West laptop");
  expect(app.texts().some(text=>text.includes("secret") || text.includes("user:p") || text.includes("#part"))).toBe(false);
});

test("workspace chat list options follow the app language and keyboard selection",async()=>{
  const app=await open("./View.fixture.tsx",{platform:"windows",width:1100,height:920});
  await app.press("id:view-groupBy-project");
  await app.keyboard.press("f6");
  expect(app.texts()).toContain("显示由脚本和智能体启动的会话");
  expect(app.texts()).toContain("最近 7 天");
  expect(app.texts()).toContain("每批加载");
  await app.keyboard.press("right");
  expect(app.accessibility("id:view-groupBy-folder")?.checked).toBe("true");
  expect(app.accessibility("id:view-groupBy-project")?.checked).toBe("false");
  expect(app.texts()).toContain("Client");
  await app.keyboard.press("right");
  expect(app.accessibility("id:view-groupBy-project")?.checked).toBe("true");
  await app.keyboard.press("tab");
  await app.keyboard.press("end");
  expect(app.accessibility("id:view-sort-created")?.checked).toBe("true");
  expect(app.accessibility("id:view-sort-activity")?.checked).toBe("false");
  expect(app.accessibility("id:view-groupBy-project")?.checked).toBe("true");
});

test("workspace chat list options split checkouts, adjust batch size and preserve settings when switching sections", async () => {
  const app = await open("./View.fixture.tsx",{platform:"windows",width:1100,height:920});
  expect(app.texts().includes("Session 12")).toBe(false);
  await app.press("id:view-pageSize-25");
  expect(app.texts()).toContain("Session 12");
  await app.press("id:view-groupBy-folder");
  expect(app.texts()).toContain("Client");
  expect(app.texts()).toContain("Server");
  await app.press("id:view-window-7d");
  expect(app.texts().includes("Session 11")).toBe(false);
  expect(app.texts()).toContain("Session 1");
  await app.press("id:workspace-nav-connection");
  await app.press("id:workspace-nav-view");
  await app.press("id:view-window-all");
  expect(app.texts()).toContain("Session 11");
  expect(app.texts()).toContain("Server");
});

test("workspace chat list options keep pinned and selected chats and scope the horizon to their machine", async () => {
  const app = await open("./View.fixture.tsx",{platform:"windows",width:1100,height:920});
  expect(app.texts().includes("Session 8")).toBe(false);
  expect(app.texts().indexOf("Session 9") < app.texts().indexOf("Session 1")).toBe(true);
  await app.press("id:keep");
  // The pin appears in both the pinned band and the project's first batch.
  expect(app.texts().filter(text=>text==="Session 8").length).toBe(2);
  // Selection bypasses the horizon, but the first batch still has ten rows.
  expect(app.texts().includes("Session 12")).toBe(false);
  expect(app.texts()).toContain("2 more chats");
  await app.press("id:more-chats-one");
  expect(app.texts()).toContain("Session 12");
  await app.press("id:view-window-7d");
  await app.press("id:view-sort-created");
  expect(app.texts()).toContain("Session 9");
  expect(app.texts().indexOf("Session 9") > app.texts().indexOf("Session 1")).toBe(true);
  expect(app.texts()).toContain("Session 8");
  expect(app.texts()).toContain("Session 12");
  expect(app.texts()).toContain("Older remote chat");
});

test("relay privacy retries a mismatched connection and withdraws consent on account change",async()=>{
  const app=await open("./View.fixture.tsx",{platform:"windows",width:1100,height:920});
  await app.press("id:privacy");
  await app.press("id:remote");
  await app.keyboard.press("f8");
  await app.press("id:privacy-reconnect");
  expect(app.texts().join(" ")).toContain("Your sessions keep running on their machines");
  await app.keyboard.press("f6");
  expect(app.texts()).toContain("\u7acb\u5373\u91cd\u65b0\u8fde\u63a5\u4ee5\u9690\u85cf\u4f60\u7684\u5730\u5740\uff1f");
  await app.keyboard.press("f7");
  expect(app.layout("id:privacy-confirm")).toBeNull();
  expect(app.texts()).toContain("Reconnects: 0");
  await app.press("id:privacy-reconnect");
  await app.press("id:privacy-confirm");
  expect(app.texts()).toContain("Reconnects: 1");
});

test("relay privacy confirms before replacing a live connection and defers loosening until reconnect",async()=>{
  const app=await open("./View.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:privacy");
  expect(app.layout("id:settings-relay-only")).toBeNull();
  await app.press("id:remote");
  const toggle="id:settings-relay-only";
  expect(app.layout(toggle)).not.toBeNull();
  await app.press(toggle);
  await app.press("id:privacy-cancel");
  expect(app.texts()).toContain("Peers can see your address on this connection.");
  await app.press(toggle);
  await app.press("id:privacy-confirm");
  expect(app.texts()).toContain("In effect: this connection routes through the relay and hides your address.");
  await app.press(toggle);
  expect(app.texts()).toContain("This connection is still relay-only. Direct connections are allowed again from your next connection.");
  expect(app.texts()).toContain("Reconnects: 1");
});

test("workspace chat list options keep connection bound to the relay account when disconnect clears the filter", async () => {
  const app = await open("./View.fixture.tsx",{platform:"windows",width:1100,height:920});
  await app.press("id:workspace-nav-connection");
  expect(app.layout("label:Transport: Direct")).not.toBeNull();
  await app.press("id:remote");
  await app.press("id:workspace-nav-connection");
  expect(app.texts()).toContain("wss://server.test");
  expect(app.layout("label:Transport: Relay")).not.toBeNull();
  expect(app.texts().includes("Direct")).toBe(false);
  await app.press("id:retrying");
  expect(app.texts()).toContain("Reconnecting");
  expect(app.layout("id:workspace-transport")).toBeNull();
  await app.press("id:remote");
  await app.press("id:workspace-nav-connection");
  await app.press("id:workspace-toggle-connection");
  expect(app.texts()).toContain("relay disconnect");
  expect(app.layout("id:workspace-transport")).toBeNull();
  await app.press("id:workspace-nav-view");
  await app.press("id:workspace-nav-connection");
  expect(app.texts()).toContain("wss://server.test");
  await app.press("id:workspace-toggle-connection");
  expect(app.texts()).toContain("dial alice");
});

test("workspace machines keep refused writes out of the grid and prevent edits after a trust or account change", async () => {
  let privateMode=false;
  let writes=0;
  const client = {
    relayUserId:"me",relayUrl:"https://test.invalid",
    machinePermissions:async()=>JSON.stringify({machineId:"host",workspaceId:"studio",roles:{viewer:"none"},users:[],shared:false}),
    setMachinePermissions:async()=>{writes++;throw new Error("Refused");},
  };
  const editor = machineGrants(client,"host",()=>true,()=>privateMode,async()=>{});
  await editor.load();
  await editor.write({role:"viewer",value:"write"});
  expect(editor.failure()).toContain("Refused");
  expect(editor.report()?.roles.viewer).toBe("none");
  privateMode=true;
  await editor.write({shared:true});
  privateMode=false;
  client.relayUserId="other";
  await editor.write({shared:true});
  expect(writes).toBe(1);
});

test("sandbox retries status, shows logs and requires confirmation before removal",async()=>{
  const app=await open("./QuickSetup.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:daemon");
  await app.press("id:machine-nav-sandbox");
  await app.waitFor("id:sandbox-refresh");
  expect(app.texts()).toContain("Status failed");
  await app.press("id:sandbox-logs");
  await app.wait(10);
  expect(app.texts()).toContain("Setup diagnostic");
  await app.press("id:sandbox-refresh");
  await app.wait(10);
  await app.press("id:sandbox-setup");
  expect(app.enabled("id:sandbox-setup")).toBe(false);
  await app.wait(600);
  expect(app.texts()).toContain("Sandbox setup completed.");
  await app.press("id:sandbox-uninstall");
  await app.press("id:sandbox-cancel");
  await app.wait(600);
  expect(app.texts()).toContain("Sandbox setup completed.");
  await app.press("id:sandbox-uninstall");
  await app.press("id:sandbox-confirm");
  await app.wait(600);
  expect(app.texts()).toContain("Not provisioned");
  expect(app.enabled("id:sandbox-setup")).toBe(true);
});

test("sandbox failed removal clears confirmation and preserves the failure when logs cannot load",async()=>{
  const app=await open("./QuickSetup.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:fail-removal");
  await app.press("id:daemon");
  await app.press("id:machine-nav-sandbox");
  await app.waitFor("id:sandbox-refresh");
  await app.press("id:sandbox-refresh");
  await app.waitFor("id:sandbox-uninstall");
  await app.press("id:sandbox-uninstall");
  await app.press("id:sandbox-confirm");
  await app.wait(600);
  await app.press("id:sandbox-logs");
  await app.wait(10);
  expect(app.texts()).toContain("Could not remove");
  expect(app.texts()).toContain("Log unavailable");
  expect(app.layout("id:sandbox-confirm")).toBeNull();
});

test("appearance language follows system changes until an explicit choice overrides them",async()=>{
  const app=await open("./QuickSetup.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{},locale:"en-US"});
  await app.press("id:setup-launch-home");
  await app.wait(80);
  await app.setLocaleSettings({languages:["ja-JP"]});
  expect(app.accessibility("id:setup-later")?.name).toBe("後で設定");
  expect(app.texts()).toContain("システム (日本語)");
  expect(app.texts()).toContain("テーマ");
  expect(app.texts()).toContain("表示モード");
  await app.press("id:settings-language");
  await app.setLocaleSettings({languages:["en-GB"]});
  expect(app.texts()).toContain("System (English)");
  await app.press("id:language-zh-CN");
  expect(app.accessibility("id:setup-later")?.name).toBe("稍后设置");
  await app.setLocaleSettings({languages:["en-US"]});
  expect(app.texts()).toContain("语言");
  await app.press("id:setup-later");
  expect(app.texts()).toContain("继续设置");
  await app.press("id:setup-launch-home");
  await app.wait(80);
  await app.press("id:settings-language");
  await app.press("id:language-system");
  expect(app.accessibility("id:setup-later")?.name).toBe("Set up later");
});

test("first run quick setup distinguishes a missing settings file from an upgrade and never interrupts existing work",async()=>{
  for (const scenario of ["fresh","upgrade","broken","empty","draft","chat","settings","deferred","shared","rejected","edited"]) {
    const {store}=connectedStore();
    store.selectedSessionId.set(scenario==="chat"?"chat":null);
    store.draftMode.set(scenario==="draft");
    store.settingsOpen.set(scenario==="settings");
    if (scenario==="shared") store.shared.selected.set("team");
    const raw=scenario==="upgrade"?"{}":scenario==="empty"?"":scenario==="broken"?"{":
      scenario==="deferred"?JSON.stringify({quickSetup:{version:1,state:"deferred"}}):null;
    await store.loadSettings(async()=>{
      if (scenario==="rejected") throw new Error("Unavailable");
      if (scenario==="edited") store.settings.set({...store.settings(),quickSetup:{version:1,state:"deferred"}});
      return raw;
    });
    store.considerQuickSetup();
    expect(store.setupOpen()).toBe(scenario==="fresh");
    store.setupOpen.set(false);
    store.draftMode.set(false);
    store.settingsOpen.set(false);
    store.shared.selected.set("");
    store.selectedSessionId.set(null);
    store.considerQuickSetup();
    expect(store.setupOpen()).toBe(false);
  }
});

test("first run quick setup opens appearance even before the local daemon connects",async()=>{
  const app=await open("./QuickSetup.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:first-launch");
  await app.wait(100);
  expect(app.layout("id:setup-later")).not.toBeNull();
  expect(app.layout("id:setup-back")).toBeNull();
  await app.press("id:setup-next");
  await app.wait(400);
  expect(app.layout("id:setup-back")).not.toBeNull();
  await app.press("id:setup-back");
  await app.wait(400);
  expect(app.layout("id:setup-back")).toBeNull();
  await app.press("id:setup-later");
  expect(app.texts()).toContain("Resume setup");
});

test("quick setup keeps exit and navigation on screen after resizing and defers on Escape",async()=>{
  const app=await open("./QuickSetup.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{},locale:"en-US"});
  await app.press("id:first-launch");
  await app.waitFor("id:setup-later");
  expect(app.texts()).toContain("Setup this machine");
  expect(app.layout("id:setup-toolbar")?.width).toBe(1100);
  await app.setViewport(560,660);
  expect(app.layout("id:setup-toolbar")?.width).toBe(560);
  for(const target of ["setup-later","setup-next"]){
    const {x,y,width,height}=app.layout("id:"+target)!;
    expect(x>=0 && y>=0 && x+width<=560 && y+height<=660).toBe(true);
  }
  await app.keyboard.press("escape");
  await app.waitUntil(()=>!app.layout("id:quick-setup"));
  expect(app.texts()).toContain("Resume setup");
});

test("sandbox in quick setup holds navigation and escape through the readiness check",async()=>{
  const app=await open("./QuickSetup.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:setup-launch-home");
  await app.wait(100);
  await app.press("id:setup-step-engine");
  await app.waitFor("id:sandbox-refresh");
  await app.press("id:sandbox-refresh");
  await app.wait(10);
  await app.press("id:sandbox-setup");
  expect(app.enabled("id:setup-next")).toBe(false);
  expect(app.enabled("id:setup-later")).toBe(false);
  await app.keyboard.press("escape");
  await app.wait(600);
  expect(app.texts()).toContain("Sandbox setup completed.");
  expect(app.enabled("id:setup-next")).toBe(true);
});

test("quick setup targets provider settings at the chosen agent and drops another agent's key draft",async()=>{
  const app=await open("./QuickSetup.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:setup-launch-home");
  await app.wait(80);
  await app.press("id:setup-step-agent");
  await app.wait(80);
  expect(app.texts()).toContain("What Antigravity sessions will use");
  expect(app.texts()).toContain("Experimental");
  await app.press("id:setup-next");
  expect(app.layout("id:setup-chat")).toBeNull();
  await app.press("id:setup-back");
  await app.wait(80);
  await app.press("id:auth-test");
  expect(app.enabled("id:setup-next")).toBe(false);
  expect(app.enabled("id:setup-agent-claude")).toBe(false);
  await app.wait(80);
  expect(app.texts()).toContain("A test message worked via cli · today");
  await app.press("id:setup-agent-claude");
  await app.wait(80);
  expect(app.texts()).toContain("What Claude sessions will use");
  expect(app.enabled("id:setup-next")).toBe(false);
  await app.press("id:auth-open");
  await app.type("id:auth-token","dummy");
  await app.press("id:setup-agent-gemini");
  await app.wait(80);
  await app.press("id:auth-open");
  expect(app.value("id:auth-token")).toBe("");
  await app.press("id:setup-next");
  expect(app.enabled("id:setup-chat")).toBe(true);
});

test("quick setup stays open when a previous requirement fails at completion",async()=>{
  const app=await open("./QuickSetup.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:break-later");
  await app.press("id:setup-launch-home");
  await app.wait(100);
  expect(app.layout("id:setup-step-appearance")!.x).toBeGreaterThan(100);
  await app.press("id:setup-step-import");
  await app.wait(800);
  await app.press("id:setup-finish");
  expect(app.enabled("id:import-selected")).toBe(false);
  await app.wait(100);
  expect(app.texts()).toContain("Invalid executable");
  expect(app.enabled("id:setup-next")).toBe(false);
});

test("quick setup checks prerequisites before restoring progress from machine settings",async()=>{
  const app=await open("./QuickSetup.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:daemon");
  await app.press("id:setup-launch-daemon");
  await app.wait(100);
  await app.press("id:setup-step-import");
  await app.press("id:setup-later");
  await app.press("id:setup-launch-home");
  await app.press("id:setup-later");
  await app.press("id:broken");
  expect(app.texts()).toContain("Resume setup");
  await app.press("id:setup-launch-home");
  await app.wait(100);
  expect(app.texts()).toContain("Invalid executable");
  expect(app.enabled("id:setup-next")).toBe(false);
  expect(app.enabled("id:setup-step-agent")).toBe(false);
});

test("local import in setup defers auto registration until finish and removes the manual action",async()=>{
  const app=await open("./QuickSetup.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:setup-launch-home");
  await app.wait(100);
  await app.press("id:setup-step-import");
  expect(app.texts()).toContain("Detected folders stay out of the workspace. Only the folders you import below become projects.");
  await app.press("id:import-auto");
  expect(app.layout("id:import-selected")).toBeNull();
  expect(app.texts()).toContain("Every detected folder becomes a project when you finish setup, and so does any folder detected later.");
  await app.wait(400);
  expect(app.texts().some(t=>t.startsWith("Registered:"))).toBe(false);
  await app.press("id:import-auto");
  expect(app.texts()).toContain("Import selected folders (1)");
  await app.press("id:import-auto");
  await app.press("id:setup-finish");
  await app.wait(600);
  expect(app.texts()).toContain("Registered: /repo");
});

test("quick setup suggests only ordinary folders and remembers manual choices between steps",async()=>{
  const app=await open("./QuickSetup.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:setup-launch-home");
  await app.wait(100);
  await app.press("id:setup-step-import");
  expect(app.texts()).toContain("Import selected folders (1)");
  await app.press("id:import-folder-0");
  await app.press("id:setup-back");
  await app.waitUntil(()=>app.enabled("id:setup-next"));
  await app.press("id:setup-next");
  expect(app.enabled("id:import-selected")).toBe(false);
  await app.press("id:setup-finish");
  await app.wait(100);
  expect(app.layout("id:setup-later")).toBeNull();
  expect(app.texts()).toContain("Set up this machine");
});

test("computer use requires an explicit driver install, then checks access and applies the owner's switch",async()=>{
  const app=await open("./NodeRuntime.fixture.tsx",{platform:"windows",width:1100,height:820,clock:{}});
  await app.press("id:local");
  await app.press("id:machine-nav-computerUse");
  await app.waitFor("id:screen-retry");
  expect(app.texts().join(" ")).toContain("Probe refused");
  await app.press("id:screen-retry");
  await app.waitFor("id:screen-install");
  expect(app.texts()).toContain("home:read:-");
  expect(app.texts()).toContain("The driver is not installed");
  await app.press("id:screen-install");
  expect(app.enabled("id:screen-switch")).toBe(false);
  await app.waitFor("id:screen-grant");
  expect(app.texts()).toContain("Not granted");
  await app.press("id:screen-grant");
  await app.wait(80);
  await app.press("id:screen-recheck");
  await app.wait(80);
  expect(app.texts()).toContain("Granted");
  expect(app.texts()).toContain("On — new chats can use the screen");
  await app.press("id:screen-switch");
  await app.wait(80);
  expect(app.texts()).toContain("home:write:false");
  expect(app.texts()).toContain("Off");
});

test("computer use on shared machines guards updates by owner, machine and relay account",async()=>{
  const app=await open("./NodeRuntime.fixture.tsx",{platform:"windows",width:1100,height:820,clock:{}});
  await app.press("id:guest");
  await app.press("id:machine-nav-computerUse");
  await app.waitFor("id:screen-install");
  expect(app.enabled("id:screen-install")).toBe(false);
  expect(app.enabled("id:screen-grant")).toBe(false);
  expect(app.enabled("id:screen-switch")).toBe(false);
  await app.press("id:machine-settings-close-btn");
  await app.press("id:switch-later");
  await app.press("id:owner");
  await app.press("id:machine-nav-computerUse");
  await app.waitFor("id:screen-install");
  expect(app.texts()).toContain("Update to cua-driver 1.0");
  expect(app.texts()).toContain("Waiting for access — grant it below");
  await app.press("id:screen-install");
  await app.wait(80);
  expect(app.texts()).toContain("owner:install:-");
  expect(app.layout("id:screen-install")).toBeNull();
  await app.press("id:screen-switch");
  await app.wait(90);
  expect(app.texts()).toContain("Permission changed");
  expect(app.texts()).toContain("Off");
  expect(app.layout("id:screen-retry")).toBeNull();
  await app.wait(1300);
  expect(app.layout("id:screen-switch")).toBeNull();
});

test("node runtime retries probes, keeps a refused draft and only installs on request",async()=>{
  const app=await open("./NodeRuntime.fixture.tsx",{platform:"windows",width:1100,height:820,clock:{}});
  await app.press("id:local");
  await app.press("id:machine-nav-node");
  await app.waitFor("id:node-retry");
  expect(app.texts().join(" ")).toContain("Probe failed");
  await app.press("id:node-retry");
  await app.waitFor("id:node-custom");
  expect(app.enabled("id:node-bundled")).toBe(false);
  await app.press("id:node-custom");
  await app.type("id:node-path","24");
  expect(app.texts()).toContain("Not checked");
  expect(app.texts()).toContain("home:read:-:-");
  await app.press("id:node-save");
  await app.wait(90);
  expect(app.texts()).toContain("Concurrent change");
  expect(app.texts()).toContain("Not checked");
  expect(app.value("id:node-path")).toBe("/bin/node24");
  await app.press("id:node-save");
  await app.wait(50);
  expect(app.texts()).toContain("home:write:/bin/node24:v4");
  await app.press("id:node-install");
  await app.wait(50);
  expect(app.texts()).toContain("home:install:-:-");
  expect(app.texts()).toContain("Downloaded Node v24.0.");
  await app.press("id:node-bundled");
  await app.wait(50);
  expect(app.texts()).toContain("home:write:/kax/node:v6");
  await app.press("id:node-system");
  await app.wait(50);
  expect(app.texts()).toContain("home:write:-:v7");
});

test("node runtime binds remote browsing and versioned saves to the managed machine",async()=>{
  const app=await open("./NodeRuntime.fixture.tsx",{platform:"windows",width:1100,height:820,clock:{}});
  await app.press("id:guest");
  expect(app.layout("id:machine-nav-daemon")).toBeNull();
  await app.press("id:machine-nav-node");
  await app.waitFor("id:node-custom");
  expect(app.enabled("id:node-custom")).toBe(false);
  expect(app.enabled("id:node-install")).toBe(false);
  await app.press("id:machine-settings-close-btn");
  await app.press("id:refresh-later");
  await app.press("id:owner");
  await app.press("id:machine-nav-node");
  await app.waitFor("id:node-custom");
  await app.press("id:node-custom");
  await app.press("id:node-browse");
  await app.waitFor("id:select-file-node24");
  await app.type("id:picker-path","/local");
  await app.wait(500);
  expect(app.value("id:picker-path")).toBe("/bin/local");
  await app.press("text:bin");
  await app.waitFor("id:select-file-node24");
  await app.press("id:select-file-node24");
  await app.press("id:select-file");
  expect(app.value("id:node-path")).toBe("/bin/node24");
  expect(app.texts()).toContain("owner:read:-:-");
  await app.press("id:node-save");
  await app.wait(50);
  expect(app.texts()).toContain("owner:write:/bin/node24:v2");
});

test("node runtime compact navigation excludes remote daemon controls and resets on account changes",async()=>{
  const app=await open("./NodeRuntime.fixture.tsx",{platform:"windows",width:640,height:780,clock:{}});
  await app.press("id:switch-later");
  await app.press("id:owner");
  await app.press("id:machine-section-picker");
  expect(app.layout("id:machine-nav-daemon")).toBeNull();
  await app.press("id:machine-nav-node");
  await app.waitFor("id:node-custom");
  await app.press("id:node-custom");
  await app.wait(1300);
  expect(app.layout("id:node-path")).toBeNull();
  expect(app.layout("id:node-install")).toBeNull();
});

test("default machine name keeps local edits across a status refresh and a refused save",async()=>{
  const app=await open("./Workspace.fixture.tsx",{platform:"windows",width:1100,height:1020,clock:{}});
  await app.press("id:local-name");
  const field="id:default-machine-name";
  await app.waitFor(field);
  await app.type(field,"Desk");
  await app.wait(1650);
  expect(app.value(field)).toBe("Desk");
  await app.press("id:default-machine-save");
  await app.wait(50);
  expect(app.texts()).toContain("Stale edit");
  expect(app.value(field)).toBe("Desk");
  await app.press("id:default-machine-save");
  await app.wait(50);
  expect(app.texts()).toContain("home:Desk:v3");
  expect(app.texts().includes("Stale edit")).toBe(false);
  expect(app.texts()).toContain("Saved.");
});

test("default machine name uses the addressed host and renews the version on each save",async()=>{
  const app=await open("./Workspace.fixture.tsx",{platform:"windows",width:1100,height:1020});
  await app.press("id:workspace-nav-machines");
  await app.press("id:load-sharing");
  await app.press("id:machine-permissions-Desktop");
  await app.press("id:machine-nav-general");
  const field="id:default-machine-name";
  await app.waitFor(field);
  expect(app.value(field)).toBe("Workstation");
  await app.type(field," Lab ");
  await app.press("id:default-machine-save");
  await app.waitUntil(()=>app.value(field)==="Workstation Lab");
  expect(app.texts()).toContain("default:Desktop:v1:Workstation Lab");
  expect(app.value("id:machine-name")).toBe("Desktop");
  await app.type(field," East");
  await app.press("id:default-machine-save");
  await app.waitUntil(()=>app.texts().includes("default:Desktop:v2:Workstation Lab East"));
  await app.press("id:machine-settings-close-btn");
  await app.press("id:machine-permissions-other");
  await app.press("id:machine-nav-general");
  await app.waitFor(field);
  expect(app.enabled("id:default-machine-save")).toBe(false);
  await app.press("id:machine-settings-close-btn");
  await app.press("id:machine-permissions-offline");
  await app.press("id:machine-nav-general");
  expect(app.layout(field)).toBeNull();
  expect(app.layout("id:machine-name")).not.toBeNull();
});

test("machine name overrides keep an unsaved edit during a roster refresh",async()=>{
  const app=await open("./Workspace.fixture.tsx",{platform:"windows",width:1100,height:1020,clock:{}});
  await app.press("id:workspace-nav-machines");
  await app.press("id:load-sharing");
  await app.press("id:peer-machine");
  await app.press("id:machine-permissions-Desktop");
  await app.press("id:machine-nav-general");
  await app.type("id:machine-name"," North");
  await app.wait(1700);
  expect(app.texts()).toContain("Peer change · Machine settings");
  expect(app.value("id:machine-name")).toBe("Desktop North");
});

test("machine name overrides require manage even for writers and reset to the relay default",async()=>{
  const app=await open("./Workspace.fixture.tsx",{platform:"windows",width:1100,height:1020});
  await app.press("id:workspace-nav-machines");
  await app.press("id:load-sharing");
  await app.press("id:machine-permissions-other");
  await app.press("id:machine-nav-general");
  expect(app.texts()).toContain("Only the machine's owner and this workspace's admins can rename it.");
  expect(app.enabled("id:rename-machine")).toBe(false);
  await app.press("id:machine-settings-close-btn");
  await app.press("id:machine-permissions-Desktop");
  await app.press("id:machine-nav-general");
  expect(app.value("id:machine-name")).toBe("Desktop");
  expect(app.enabled("id:rename-machine")).toBe(false);
  await app.press("id:reset-machine-name");
  await app.waitUntil(()=>app.value("id:machine-name")==="Workstation");
  expect(app.texts()).toContain("rename:Desktop:null");
  expect(app.layout("id:reset-machine-name")).toBeNull();
  await app.type("id:machine-name"," East  ");
  await app.press("id:rename-machine");
  await app.waitUntil(()=>app.texts().includes("Workstation East · Machine settings"));
  expect(app.value("id:machine-name")).toBe("Workstation East");
  await app.press("id:machine-settings-close-btn");
  expect(app.texts()).toContain("Workstation East");
});

test("machine sharing rechecks ownership and trust before submitting an owner write",async()=>{
  const {store,relay}=connectedStore();
  const url="https://workspace.invalid";
  const report={machineId:"a",roles:{},users:[],shared:false,workspaceId:"studio"};
  let refused=false;
  let reads=0;
  let saved=false;
  let writes=0;
  Object.assign(relay,{relayUrl:url,
    machineAccess:async()=>JSON.stringify([{machineId:"a",permission:"write",shared:saved}]),
    machinePermissions:async()=>{
      reads++;
      if (saved) throw Error("Follow-up failed");
      return JSON.stringify(refused?null:report);
    },
    setMachinePermissions:async()=>{writes++;saved=true;},
  });
  store.relayAccountId.set("account");
  store.relayUrl.set(url);
  store.shared.selected.set("studio");
  await store.shared.loadAccess();
  await store.toggleMachineSharing("a");
  const w={workspaceId:"studio",role:"owner" as const,name:"North",projects:[]};
  store.shared.workspaces.set([{...w,trustMode:"private"}]);
  await store.toggleMachineSharing("a");
  expect(reads).toBe(0);
  store.shared.workspaces.set([{...w,trustMode:"trusted"}]);
  refused=true;
  expect(await store.toggleMachineSharing("a")).toBe(false);
  refused=false;
  report.workspaceId="";
  expect(await store.toggleMachineSharing("a")).toBe(false);
  report.workspaceId="studio";
  report.shared=true;
  expect(await store.toggleMachineSharing("a")).toBe(false);
  expect(writes).toBe(0);
  report.shared=false;
  expect(await store.toggleMachineSharing("a")).toBe(true);
  expect(writes).toBe(1);
  expect(store.shared.sharing().get("a")).toBe(true);
  saved=false;
  await store.shared.loadAccess();
  const change=store.toggleMachineSharing("a");
  relay.emit({type:"nsh.relay.state",state:"disconnected"});
  expect(await change).toBe(undefined);
  expect(writes).toBe(1);
  expect(store.shared.sharing().size).toBe(0);
});

test("machine sharing is owner-only, waits for the relay, and restores the actual state after refusal",async()=>{
  const app=await open("./Workspace.fixture.tsx",{platform:"windows",width:1100,height:1020});
  await app.press("id:workspace-nav-machines");
  await app.press("id:load-sharing");
  const toggle="id:machine-share-Desktop";
  const stop="Shared with your workspace. Click to make it private.";
  const start="Private — only you can see this machine. Click to share it with your workspace.";
  await app.waitFor(toggle);
  expect(app.layout("id:machine-share-other")).toBeNull();
  await app.hover(toggle);
  await app.waitUntil(()=>app.texts().includes(stop));
  await app.press(toggle);
  expect(app.enabled(toggle)).toBe(false);
  await app.press("id:finish-sharing");
  await app.waitUntil(()=>app.enabled(toggle));
  await app.hover(toggle);
  await app.waitUntil(()=>app.texts().includes(start));
  await app.press(toggle);
  await app.press("id:fail-sharing");
  await app.waitUntil(()=>app.texts().includes("Could not change sharing for this machine"));
  await app.hover(toggle);
  await app.waitUntil(()=>app.texts().includes(start));
  await app.press("id:load-sharing");
  await app.waitUntil(()=>!app.texts().includes("Could not change sharing for this machine"));
  await app.press("id:private");
  expect(app.enabled(toggle)).toBe(false);
});

test("machine rows distinguish refusal, relay-bound identity and cached reachability",async()=>{
  const app=await open("./Workspace.fixture.tsx",{platform:"windows",width:1100,height:1020});
  await app.press("id:workspace-nav-machines");
  expect(app.texts().includes("no access")).toBe(false);
  await app.press("id:machine-marks");
  expect(app.texts().filter(s=>s==="no access").length).toBe(1);
  expect(app.layout("id:this-machine-Desktop")).toBeNull();
  expect(app.layout("id:this-machine-other")).not.toBeNull();
  await app.hover("id:machine-status-Desktop");
  await app.waitUntil(()=>app.texts().includes("no access to this machine"));
  await app.setLocaleSettings({languages:["zh-CN"]});
  expect(app.texts()).toContain("无权访问");
  expect(app.texts()).toContain("本机");
  expect(app.accessibility("id:machine-status-Desktop")?.label).toBe("无权访问此机器");
  await app.press("id:outage");
  expect(app.texts().filter(s=>s==="缓存").length).toBe(3);
  expect(app.texts().filter(s=>s.includes("Transport closed"))).toEqual(["Transport closed"]);
  expect(app.texts()).toContain("显示的是 刚刚 的机器与会话");
  expect(app.accessibility("id:machine-cached-other")?.label).toBe("来自中继最后一次响应时（刚刚）");
  expect(app.accessibility("id:machine-status-other")?.label).toBe("在线状态未知");
  await app.setLocaleSettings({languages:["en-US"]});
  expect(app.texts().includes("Checking what you may do on this machine…")).toBe(false);
  expect(app.texts().filter(s=>s==="cached").length).toBe(3);
  await app.hover("id:machine-status-other");
  await app.waitUntil(()=>app.texts().includes("liveness unknown"));
  await app.hover("id:machine-cached-other");
  await app.waitUntil(()=>app.texts().includes("From the last time the relay answered, just now"));
  expect(app.enabled("id:machine-permissions-other")).toBe(false);
});

test("workspace machines open the right permission editor and refresh the whole grid and effective grants", async () => {
  const app = await open("./Workspace.fixture.tsx",{platform:"windows",width:1100,height:1020});
  await app.press("id:workspace-nav-machines");
  expect(app.texts()).toContain("Desktop");
  await app.press("id:machine-permissions-Desktop");
  expect(app.texts()).toContain("Share this machine");
  await app.press("id:directory-profile-Bao");
  expect(app.texts()).toContain("Offline");
  expect(app.layout("id:viewer-access")).toBeNull();
  await app.keyboard.press("escape");
  expect(app.layout("id:viewer-profile")).toBeNull();
  await app.press("id:grant-role-viewer");
  await app.press("id:grant-role-viewer-read");
  expect(app.texts()).toContain("Desktop:read:read");
  await app.press("id:grant-user-Bao");
  await app.press("id:grant-user-Bao-none");
  expect(app.texts()).toContain("Desktop:read:none");
  expect(app.texts()).toContain("→ No access");
});

test("workspace archive settings refuse plaintext when archive history is sealed or unreadable", async () => {
  let offline = true;
  let writes = 0;
  const client = {
    relayUrl:"https://example.invalid",relayUserId:"me",
    deleteArchive:async()=>{throw Error("Unexpected delete");},
    workspaceArchiveSettings:async(id:string,raw:string|null)=>{
      if (raw) writes++;
      return JSON.stringify({id,archiveEnabled:false,archiveMode:"raw",archiveQuotaBytes:0,archiveRetentionDays:0});
    },
    workspaceArchives:async()=>{
      if (offline) throw new Error("failed to read history");
      return JSON.stringify({archives:[{workspaceId:"a",hasSealedChunks:true,totalBytes:512}],totalBytes:0});
    },
  };
  const model = workspaceArchives(client,"a",()=>true,()=>true);
  await model.load();
  expect(model.rawBlocked()).toBe(true);
  model.mode.set("raw");
  await model.save();
  expect(model.confirmation()).toBe(null);
  await model.save(true);
  offline=false;
  await model.load();
  expect(model.total()).toBe(512);
  expect(model.rawBlocked()).toBe(true);
  model.mode.set("raw");
  await model.save();
  expect(model.confirmation()).toBe(null);
  await model.save(true);
  expect(writes).toBe(0);
});

test("workspace archive delete rejects stale accounts and duplicate requests, and keeps failures visible",async()=>{
  let calls=0;
  let reject!:(e:Error)=>void;
  const client={
    relayUrl:"https://workspace.invalid",relayUserId:"me",
    workspaceArchiveSettings:async()=>JSON.stringify({id:"w",archiveEnabled:false,archiveMode:"raw",archiveQuotaBytes:0}),
    workspaceArchives:async()=>JSON.stringify({archives:[{
      workspaceId:"w",sessionId:"a",ownerUserId:"me",hasSealedChunks:true,totalBytes:123,
    }],totalBytes:123}),
    deleteArchive:async()=>{
      calls++;
      return new Promise<string>((_,fail)=>{reject=fail;});
    },
  };
  const policy=workspaceArchives(client,"w",()=>true,()=>true);
  await policy.load();
  const row=policy.inventory()!.archives[0]!;
  policy.requestDelete(row);
  client.relayUserId="other";
  await policy.confirmDelete();
  expect(calls).toBe(0);
  client.relayUserId="me";
  policy.cancelDelete();
  policy.requestDelete(row);
  const result=policy.confirmDelete();
  policy.cancelDelete();
  await policy.confirmDelete();
  expect(calls).toBe(1);
  reject(Error("Archive refused"));
  await result;
  expect(policy.deleteError()).toBe("Archive refused");
  expect(policy.deleting()).toBe(row);
  expect(policy.total()).toBe(123);
  const retry=policy.confirmDelete();
  client.relayUserId="other";
  reject(Error("Disconnected"));
  await retry;
  expect(policy.deleting()).toBeNull();
  expect(policy.total()).toBe(123);
});

test("workspace archive fork restricts mixed archives to pinned targets, and stops on account change",async()=>{
  const client={
    relayUrl:"https://workspace.invalid",relayUserId:"me",
    workspaceArchiveSettings:async()=>JSON.stringify({id:"w",archiveEnabled:false,archiveMode:"raw",archiveQuotaBytes:0}),
    workspaceArchives:async()=>JSON.stringify({archives:[{
      workspaceId:"w",sessionId:"a",ownerUserId:"me",hasSealedChunks:true,hasRawChunks:true,totalBytes:123,
    }],totalBytes:123}),
    archiveMachineKey:(machine:string)=>machine==="other"?"saved-key":"",
    forkArchive:async()=>{calls++;return "new";},
    deleteArchive:async()=>{throw Error("Unexpected delete");},
  };
  let calls=0;
  const policy=workspaceArchives(client,"w",()=>true,()=>true,()=>["unknown","other"].map(machineId=>({machineId,name:machineId})));
  await policy.load();
  policy.requestFork(policy.inventory()!.archives[0]!);
  expect(policy.forkTargets().map(m=>m.machineId)).toEqual(["other"]);
  client.relayUserId="other";
  await policy.confirmFork();
  expect(calls).toBe(0);
});

test("workspace archive org recovery gates the quorum and preserves shares on failure",async()=>{
  const app=await open("./Workspace.fixture.tsx",{platform:"windows",width:1020,height:1200});
  await app.press("id:org-archive");
  await app.press("id:workspace-nav-archives");
  await app.press("id:view-archive-chat-Org");
  await app.waitFor("id:recover-org");
  await app.press("id:recover-org");
  await app.type("id:org-share-1","one");
  await app.type("id:org-share-2","two");
  expect(app.enabled("id:org-reconstruct")).toBe(false);
  await app.type("id:org-share-3","three");
  await app.press("id:org-reconstruct");
  await app.waitUntil(()=>app.texts().some(t=>t.includes("Shares do not open")));
  await app.press("id:close-org");
  expect(app.texts().some(t=>t.includes("Shares do not open"))).toBe(false);
  expect(app.texts()).toContain("Retry");
  await app.press("id:recover-org");
  expect(app.enabled("id:org-reconstruct")).toBe(false);
  for(let i=1;i<=3;i++) await app.type("id:org-share-"+i,"test-"+i);
  await app.press("id:org-reconstruct");
  await app.waitUntil(()=>app.texts().some(t=>t.includes("Shares do not open")));
  await app.press("id:add-org-share");
  await app.type("id:org-share-4","four");
  await app.press("id:org-reconstruct");
  await app.waitUntil(()=>app.texts().includes("Recovered transcript"));
  expect(app.layout("id:org-share-1")).toBeNull();
});

test("workspace archive export offers the portable bundle and treats a cancelled save as a normal return",async()=>{
  const app=await open("./Workspace.fixture.tsx",{platform:"windows",width:1020,height:1180});
  await app.press("id:workspace-nav-archives");
  await app.press("id:view-archive-chat-Bao");
  await app.waitFor("id:export-atif");
  await app.press("id:export-atif");
  await app.waitUntil(()=>app.texts().includes("export:chat-Bao") && app.enabled("id:export-atif"));
  expect(app.texts()).not.toContain("Could not export this archive as ATIF.");
  await app.press("id:export-atif");
  await app.waitUntil(()=>app.texts().includes("Could not export this archive as ATIF."));
});

test("workspace archive viewer shows the selected conversation with storage warnings and returns to the list",async()=>{
  const app=await open("./Workspace.fixture.tsx",{platform:"windows",width:1020,height:1180});
  await app.press("id:workspace-nav-archives");
  await app.waitFor("id:view-archive-chat-me");
  await app.press("id:view-archive-chat-me");
  await app.waitUntil(()=>app.texts().includes("The report is ready."));
  expect(app.layout("id:export-atif")).toBeNull();
  expect(app.texts()).toContain("Where is the report?");
  expect(app.texts().some(t=>t.includes("Plaintext archive"))).toBe(true);
  expect(app.texts().some(t=>t.includes("Partial archive"))).toBe(true);
  await app.press("id:close-archive");
  expect(app.texts()).not.toContain("Where is the report?");
});

test("workspace archive fork chooses a machine, trims the working folder and reports the new session",async()=>{
  const app=await open("./Workspace.fixture.tsx",{platform:"windows",width:1020,height:1180});
  await app.press("id:workspace-nav-archives");
  await app.waitFor("id:fork-archive-chat-me");
  await app.press("id:fork-archive-chat-me");
  await app.press("id:fork-target");
  await app.press("id:fork-target-other");
  await app.type("id:fork-cwd"," /work/other ");
  await app.press("id:fork-confirm");
  await app.waitUntil(()=>app.texts().includes("Fork requested: forked"));
  expect(app.texts()).toContain("fork:other:/work/other");
});

test("workspace archive delete requires owner confirmation and preserves other rows",async()=>{
  const app=await open("./Workspace.fixture.tsx",{platform:"windows",width:1020,height:1180});
  await app.press("id:workspace-nav-archives");
  await app.waitFor("id:delete-archive-chat-me");
  expect(app.layout("id:delete-archive-chat-Bao")).toBeNull();
  await app.press("id:delete-archive-chat-me");
  await app.press("id:cancel-delete-archive");
  expect(app.texts()).not.toContain("deleted:chat-me");
  await app.press("id:delete-archive-chat-me");
  await app.press("id:confirm-delete-archive");
  await app.waitUntil(()=>app.texts().includes("deleted:chat-me"));
  expect(app.texts()).not.toContain("chat-me");
  expect(app.texts()).toContain("chat-Bao");
  expect(app.texts()).toContain("Archived sessions (1)");
});

test("workspace archive settings require raw consent, preserve exact quota and block downgrade", async () => {
  const app = await open("./Workspace.fixture.tsx",{platform:"windows",width:1020,height:1060});
  await app.press("id:workspace-nav-archives");
  await app.press("id:archive-mode-raw");
  await app.press("id:archive-save");
  expect(app.texts()).toContain("Enable plaintext relay archiving?");
  expect(app.texts().includes("studio:raw:30:untouched")).toBe(false);
  await app.press("id:archive-confirm");
  expect(app.texts()).toContain("studio:raw:30:untouched");
  await app.press("id:archive-mode-encrypted");
  await app.press("id:archive-save");
  expect(app.texts()).toContain("Switch to end-to-end encrypted archiving?");
  await app.press("id:archive-confirm");
  expect(app.texts()).toContain("studio:encrypted:30:untouched");
  expect(app.texts()).toContain("Switching from encrypted to raw mode is disabled once a workspace uses encrypted archives.");
  expect(app.texts()).toContain("Recovery posture");
});

test("relay authentication handles a live refusal only from the current connection",async()=>{
  const {store,relay}=connectedStore();
  const account={accountId:"one",userId:"me",relayUrl:"https://workspace.invalid",displayName:"Alex"};
  const refused=(connectionId:string)=>relay.emit({type:"nsh.relay.refused",...account,connectionId,credentialRefusal:"device-revoked"});
  Object.assign(relay,{
    connectAccount:async()=>JSON.stringify({...account,connectionId:"current",machines:store.remoteMachines()}),
    orgTree:async()=>JSON.stringify({workspaces:[]}),
    machineAccess:async()=>"[]",
  });
  await store.connectRelay("one");
  store.shared.selected.set("studio");
  refused("old");
  expect(store.relayState()).toBe("connected");
  refused("current");
  expect(store.relayState()).toBe("error");
  expect(store.requiresRelayAuth()).toBe(true);
  expect(store.credentialProblem()?.detail.includes("Sign in again")).toBe(true);
  Object.assign(relay,{connectAccount:async()=>{
    refused("next");
    return JSON.stringify({...account,connectionId:"next",machines:[]});
  }});
  await store.connectRelay("one");
  expect(store.relayState()).toBe("error");
});

test("relay authentication names the refused account and stops retrying a suspended membership",async()=>{
  const {store,relay}=connectedStore();
  const account={accountId:"one",userId:"me",relayUrl:"https://workspace.invalid",displayName:"Alex",hasSecretKey:true,signedOut:false};
  store.relayAccounts.set([account]);
  const response=(reason:string)=>JSON.stringify({...account,credentialRefusal:reason});
  Object.assign(relay,{connectAccount:async()=>response("device-revoked"),disconnect:async()=>{}});
  await store.connectRelay();
  expect(store.relayAccountId()).toBe("one");
  expect(store.relayState()).toBe("error");
  expect(store.relayError()?.includes("Alex on workspace.invalid")).toBe(true);
  expect(store.relayError()?.includes("Sign in again")).toBe(true);
  store.relayState.set("connected");
  store.shared.selected.set("studio");
  Object.assign(relay,{refreshMachines:async()=>response("account-suspended")});
  await store.refreshRelayMachines();
  expect(store.relayState()).toBe("error");
  expect(store.relayError()?.includes("Ask them to restore it")).toBe(true);
  expect(store.outage.visible()).toBe(false);
  expect(store.shared.writableMachine("a")).toBe(false);
  Object.assign(relay,{connectAccount:async()=>{throw Error("Network unavailable");}});
  await store.connectRelay("one");
  expect(store.credentialProblem()).toBeNull();
  expect(store.relayError()).toBe("Network unavailable");
});

for(const [key,title,signIn] of [["f7","This account was revoked on this device",true],["f6","This account is suspended",false]] as const)
  test("relay membership gate shows the appropriate remedy: "+title,async()=>{
    const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1000,height:850});
    await app.keyboard.press(key);
    await app.waitFor("text:"+title);
    expect(!!app.layout("id:relay-sign-in")).toBe(signIn);
  });

test("relay membership gate stays through refreshed credentials and forgets a previous account",()=>{
  const {store}=connectedStore();
  const account={accountId:"one",userId:"me",relayUrl:"https://workspace.invalid",displayName:"Alex",hasSecretKey:true,signedOut:false};
  store.shared.selected.set("studio");
  store.relayAccountId.set(null);
  expect(store.requiresRelayAuth()).toBe(true);
  store.relayUrl.set("https://WORKSPACE.invalid/");
  store.relayAccountId.set("one");
  store.relayAccounts.set([{...account,signedOut:true}]);
  expect(store.requiresRelayAuth()).toBe(true);
  store.relayAccounts.set([{...account,hasSecretKey:false}]);
  expect(store.requiresRelayAuth()).toBe(true);
  store.beginReauthentication();
  store.relayAccounts.set([account]);
  expect(store.requiresRelayAuth()).toBe(true);
  store.relayAccountId.set("two");
  expect(store.reauthenticating()).toBe(false);
  store.relayAccountId.set("one");
  expect(store.requiresRelayAuth()).toBe(false);
});

test("relay membership gate covers a removed account, probes its server and releases Local",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:980,height:700});
  expect(app.layout("id:relay-sign-in")).toBeNull();
  await app.press("id:no-servers");
  expect(app.texts()).toContain("Sign in to continue");
  await app.press("id:relay-sign-in");
  await app.waitFor("id:join-phone");
  expect(app.texts().some(line=>line.includes("workspace.invalid"))).toBe(true);
  await app.press("id:join-reset");
  await app.press("id:join-check");
  await app.waitFor("id:join-phone");
  await app.press("id:join-close");
  await app.press("id:fixture-local");
  expect(app.layout("id:relay-sign-in")).toBeNull();
});

test("join server opens from the corner without a saved account and rejects an invalid address",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:980,height:700});
  await app.press("id:no-servers");
  await app.press("id:rail-servers");
  expect(app.texts()).toContain("No servers yet");
  await app.press("id:server-join");
  await app.type("id:join-address","kax://join?code=other");
  await app.press("id:join-check");
  expect(app.texts()).toContain("That invite link does not name a server.");
});

test("join server binds cleartext consent to the checked address and verifies the product again",async()=>{
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:700});
  await app.type("id:join-address","http://lab.invalid");
  await app.press("id:join-check");
  await app.waitFor("id:join-accept-http");
  await app.type("id:join-address","/other");
  expect(app.layout("id:join-accept-http")).toBeNull();
  await app.press("id:join-check");
  await app.waitFor("id:join-accept-http");
  await app.press("id:join-accept-http");
  await app.waitUntil(()=>app.texts().includes("lab.invalid answered, but it isn't a KAX relay."));
});

async function registrationForm(host:string) {
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:940});
  await app.type("id:join-address",host);
  await app.press("id:join-check");
  await app.press("id:join-register");
  await app.type("id:join-email"," member@example.org ");
  await app.type("id:join-name"," Member ");
  return app;
}

test("join server tabs follow the keyboard without changing modes while editing an address",async()=>{
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:840});
  await app.keyboard.press("f7");
  await app.type("id:join-address","old.invalid");
  await app.press("id:join-check");
  await app.waitFor("id:join-signin");
  await app.press("id:join-signin");
  await app.keyboard.press("right");
  await app.waitFor("id:join-name",{timeout:1500});
  expect(app.texts()).toContain("确认密码");
  await app.keyboard.press("home");
  expect(app.layout("id:join-name")).toBeNull();
  await app.keyboard.press("end");
  await app.type("id:join-email","member@example.org");
  await app.keyboard.press("left");
  expect(app.layout("id:join-name")).not.toBeNull();
  await app.type("id:join-confirm","a");
  expect(app.texts()).toContain("两次输入的密码不一致。");
});

test("join server registration defers validation, requires confirmation and waits for email",async()=>{
  const app=await registrationForm("verify.old.invalid");
  await app.type("id:join-password","short");
  expect(app.texts()).not.toContain("Too short. Choose a password of at least 8 characters.");
  await app.type("id:join-confirm","short123");
  expect(app.texts()).toContain("Too short. Choose a password of at least 8 characters.");
  expect(app.texts()).toContain("The two passwords don't match.");
  expect(app.accessibility("id:join-password")?.description).toBe("Too short. Choose a password of at least 8 characters.");
  expect(app.accessibility("id:join-confirm")?.description).toBe("The two passwords don't match.");
  expect(app.enabled("id:join-submit")).toBe(false);
  await app.type("id:join-password","123");
  await app.press("id:join-submit");
  await app.waitUntil(()=>app.texts().includes("Check your email"));
  expect(app.texts()).not.toContain("connected:member");
  await app.press("id:join-return");
  expect(app.layout("id:join-confirm")).toBeNull();
  await app.press("id:join-submit");
  await app.waitUntil(()=>app.texts().includes("connected:member"));
});

test("join server registration retries failed verification and refreshes refused proof without resubmitting",async()=>{
  const app=await registrationForm("proof.old.invalid");
  await app.type("id:join-password","short123");
  await app.type("id:join-confirm","short123");
  expect(app.enabled("id:join-submit")).toBe(false);
  await app.press("id:join-retry-proof");
  await app.waitUntil(()=>app.texts().includes("Verified"));
  await app.press("id:join-submit");
  await app.waitUntil(()=>app.texts().includes("The verification check expired. It is being redone; try again in a moment."));
  await app.waitUntil(()=>app.texts().includes("Verified"));
  expect(app.texts()).not.toContain("The verification check expired. It is being redone; try again in a moment.");
  expect(app.texts()).not.toContain("connected:member");
  await app.press("id:join-submit");
  await app.waitUntil(()=>app.texts().includes("connected:member"));
});

test("join server registration ignores late creation after returning to the address step",async()=>{
  const app=await registrationForm("late.old.invalid");
  await app.type("id:join-password","short123");
  await app.type("id:join-confirm","short123");
  await app.press("id:join-submit");
  await app.press("id:join-reset");
  await app.wait(650);
  expect(app.layout("id:join-address")).not.toBeNull();
  expect(app.texts()).not.toContain("connected:member");
});

test("join server registration directs an already created account to sign-in when automatic login fails",async()=>{
  const app=await registrationForm("created.old.invalid");
  await app.type("id:join-password","short123");
  await app.type("id:join-confirm","short123");
  await app.press("id:join-submit");
  await app.waitUntil(()=>app.texts().includes("Account created"));
  expect(app.layout("id:join-submit")).toBeNull();
  await app.press("id:join-return");
  expect(app.layout("id:join-confirm")).toBeNull();
});

test("join server offers password login for older servers and accepts existing short passwords",async()=>{
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:700});
  await app.type("id:join-address","old.invalid");
  await app.press("id:join-check");
  await app.waitFor("id:join-email");
  expect(app.layout("id:join-browser")).toBeNull();
  await app.type("id:join-email"," member@example.org ");
  expect(app.enabled("id:join-submit")).toBe(false);
  await app.type("id:join-password","pass");
  await app.press("id:join-submit");
  await app.waitUntil(()=>app.texts().includes("connected:member"));
});

test("join server offers phone approval even when browser and password login are disabled",async()=>{
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:700});
  await app.type("id:join-address","phone.invalid");
  await app.press("id:join-check");
  await app.waitFor("id:join-phone");
  expect(app.layout("id:join-browser")).toBeNull();
  expect(app.layout("id:join-email")).toBeNull();
  await app.press("id:join-phone");
  await app.waitFor("id:phone-qr");
  expect(app.texts()).toContain("123-456");
  expect(app.texts()).toContain("ABCD-1234");
  await app.press("id:phone-back");
  await app.wait(1150);
  expect(app.texts()).not.toContain("connected:demo");
});

async function recoveryScreen(host:string) {
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:840});
  await app.type("id:join-address",host);
  await app.press("id:join-check");
  await app.press("id:join-phone");
  await app.waitFor("id:recover-code");
  return app;
}

test("join server recovery follows the selected language across the device prompt and invalid key",async()=>{
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:840});
  await app.keyboard.press("f7");
  expect(app.accessibility("id:join-address")?.name).toBe("邀请链接或地址");
  await app.type("id:join-address","recover.invalid");
  await app.press("id:join-check");
  await app.waitFor("id:join-phone");
  expect(app.texts()).toContain("使用手机登录");
  await app.press("id:join-phone");
  await app.waitFor("id:recover-key");
  expect(app.texts()).toContain("567-890");
  expect(app.texts()).toContain("不设置恢复直接继续");
  await app.press("id:recover-key");
  await app.type("id:recover-input","Recovery key: invalid Recovery key: other");
  await app.press("id:recover-submit");
  expect(app.texts().some(t=>t.includes("不止一个恢复密钥"))).toBe(true);
  await app.keyboard.press("f8");
  expect(app.texts().some(t=>t.includes("複数の復旧キー"))).toBe(true);
  await app.press("id:recover-switch");
  await app.type("id:recover-input","abcd-efgh-jklm-npqr");
  await app.press("id:recover-submit");
  await app.waitUntil(()=>app.texts().includes("connected:existing"));
});

test("join server recovery rejects ambiguous exports and accepts an uppercase recovery code",async()=>{
  const app=await recoveryScreen("recover.invalid");
  expect(app.texts()).toContain("567-890");
  await app.press("id:recover-key");
  expect(app.enabled("id:recover-submit")).toBe(false);
  await app.type("id:recover-input","Recovery key: invalid Recovery key: other");
  await app.press("id:recover-submit");
  expect(app.texts()).toContain("That text holds more than one recovery key. Paste one exported file, once.");
  await app.press("id:recover-switch");
  await app.type("id:recover-input","abcd-efgh-jklm-npqr");
  await app.press("id:recover-submit");
  await app.waitUntil(()=>app.texts().includes("connected:existing"));
});

test("join server recovery retries a failed connection without asking for the key again",async()=>{
  const app=await recoveryScreen("retry.recover.invalid");
  await app.press("id:recover-code");
  await app.type("id:recover-input","ABCD-EFGH-JKLM-NPQR");
  await app.press("id:recover-submit");
  await app.waitFor("id:recover-retry");
  expect(app.layout("id:recover-input")).toBeNull();
  await app.press("id:recover-retry");
  await app.waitUntil(()=>app.texts().includes("connected:existing"));
});

test("join server recovery can skip and explains the effect on session access",async()=>{
  const app=await recoveryScreen("recover.invalid");
  expect(app.texts().some(text=>text.includes("Skipping keeps you signed in"))).toBe(true);
  await app.press("id:recover-skip");
  await app.waitUntil(()=>app.texts().includes("connected:existing"));
});

test("join server recovery retries transient approval errors and completes once approved",async()=>{
  const app=await recoveryScreen("approve.invalid");
  await app.waitUntil(()=>app.texts().includes("Network interrupted"));
  await app.waitUntil(()=>app.texts().includes("connected:existing"));
});

test("join server holds the first device at the one-time code until acknowledgement",async()=>{
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:840});
  await app.type("id:join-address","fresh.invalid");
  await app.press("id:join-check");
  await app.press("id:join-phone");
  await app.waitUntil(()=>app.texts().includes("Save this recovery code"));
  expect(app.texts()).toContain("ABCD-EFGH-JKLM-NPQR");
  expect(app.texts()).not.toContain("connected:new");
  expect(app.layout("id:join-reset")).toBeNull();
  await app.keyboard.press("f8");
  expect(app.texts()).toContain("リカバリーコードを保存");
  expect(app.texts()).toContain("ABCD-EFGH-JKLM-NPQR");
  await app.press("id:recovery-file-new");
  await app.waitUntil(()=>app.texts().includes("保存しました。"));
  await app.keyboard.press("f7");
  expect(app.texts()).toContain("已保存。");
  await app.press("id:recovery-saved-new");
  await app.waitUntil(()=>app.texts().includes("connected:new"));
});

test("join server keeps denied and expired phone requests terminal until explicit retry",async()=>{
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:840});
  await app.type("id:join-address","deny.invalid");
  await app.press("id:join-check");
  await app.press("id:join-phone");
  await app.waitUntil(()=>app.texts().includes("Sign-in was denied."));
  await app.wait(1100);
  expect(app.layout("id:phone-qr")).toBeNull();
  await app.press("id:phone-retry");
  await app.waitUntil(()=>app.texts().includes("This sign-in code has expired."));
  await app.press("id:phone-retry");
  await app.waitUntil(()=>app.texts().includes("connected:demo"));
});

test("join server shows phone polling backoff and retains the code",async()=>{
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:840});
  await app.type("id:join-address","limit.invalid");
  await app.press("id:join-check");
  await app.press("id:join-phone");
  await app.waitUntil(()=>app.texts().some(s=>s.includes("Retrying automatically in 10s")));
  expect(app.texts()).toContain("ABCD-1234");
});

test("join server retries failed provider discovery before allowing sign-in",async()=>{
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:700});
  await app.type("id:join-address","retry.invalid");
  await app.press("id:join-check");
  await app.waitFor("id:providers-retry");
  expect(app.layout("id:join-browser")).toBeNull();
  await app.press("id:providers-retry");
  await app.waitFor("id:join-browser");
  expect(app.layout("id:join-password")).toBeNull();
});

test("join server shows the checked browser code, switches after approval and cancels on restart",async()=>{
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:700});
  await app.type("id:join-address","kax://join?relay=https%3A%2F%2Fserver.invalid");
  await app.press("id:join-check");
  await app.press("id:join-browser");
  await app.waitUntil(()=>app.texts().includes("https://server.invalid/device?user_code=ABCD"));
  expect(app.texts()).toContain("ABCD");
  await app.press("id:join-reset");
  await app.wait(1150);
  expect(app.texts()).not.toContain("connected:demo");
  await app.press("id:join-check");
  await app.press("id:join-browser");
  await app.waitUntil(()=>app.texts().includes("connected:demo"));
});

test("join server ignores a late successful probe after the address changes",async()=>{
  const app=await open("./JoinServer.fixture.tsx",{platform:"windows",width:980,height:700});
  await app.type("id:join-address","slow.invalid");
  await app.press("id:join-check");
  await app.type("id:join-address",".test");
  await app.wait(650);
  expect(app.layout("id:join-address")).not.toBeNull();
  expect(app.layout("id:join-browser")).toBeNull();
});

test("server menu distinguishes matching identities and only dials when changing servers",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1000,height:670});
  await app.press("id:rail-servers");
  expect(app.texts()).toContain("as Alex · user-one");
  expect(app.texts()).toContain("as Alex · user-two");
  expect(app.texts()).toContain("as Jules");
  expect(app.layout("id:server-out")).toBeNull();
  await app.press("id:server-one");
  expect(app.texts().join(" ")).not.toContain("dial:");
  await app.press("id:rail-servers");
  await app.press("id:server-two");
  await app.waitUntil(()=>app.texts().includes("dial:two"));
  await app.waitFor("id:workspace-home");
});

test("server menu separates chat history and unsent replies across matching machine and session ids",()=>{
  const {store,relay,roster}=connectedStore();
  store.relayUrl.set("https://workspace.invalid");
  store.relayAccountId.set("first");
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",seq:1,event:{kind:"user_message",data:{text:"Private"}}});
  store.selectSession("chat");
  store.composerDraft.set("Unsent");
  store.spawnOrigin.set("relay");
  store.spawnMachineId.set("a");
  store.draftText.set("Private draft");
  expect(store.activeTranscript().entries.length).toBe(1);
  store.relayAccountId.set("second");
  roster();
  store.selectSession("chat");
  expect(store.activeTranscript().entries.length).toBe(0);
  expect(store.composerDraft()).toBe("");
  expect(store.draftText()).toBe("");
  store.relayAccountId.set("first");
  expect(store.draftText()).toBe("Private draft");
  expect(store.composerDraft()).toBe("Unsent");
  expect(store.activeTranscript().entries.length).toBe(1);
});

test("server menu keeps attachments separate across live switches and pending rosters",async()=>{
  const {store,relay,roster}=connectedStore();
  Object.assign(relay,{
    connectAccount:async(accountId:string)=>JSON.stringify({accountId,relayUrl:"https://"+accountId+".invalid",machines:[]}),
    orgTree:async()=>JSON.stringify({workspaces:[]}),
  });
  const file={id:"file",name:"attached.txt",payload:"AA==",bytes:1};
  for (const [index,id] of ["first","second","first"].entries()) {
    await store.connectRelay(id);
    store.selectedSessionId.set("chat");
    if (index===0) store.composerDraft.set("pending");
    else expect(store.composerDraft()).toBe(index===1 ? "" : "pending");
    roster();
    store.selectSession("chat");
    if (index===0) store.composerFiles.set([file]);
    if (index===1) expect(store.composerFiles()).toEqual([]);
  }
  expect(store.composerFiles()).toEqual([file]);
});

test("server menu signs out only the checked identity and reports an offline revocation",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1000,height:700});
  await app.press("id:rail-servers");
  await app.press("id:server-sign-out");
  await app.waitUntil(()=>app.texts().includes("closed|logout:one"));
  expect(app.layout("id:server-one")).toBeNull();
  expect(app.texts()).toContain("as Alex");
  expect(app.layout("id:rail-workspace-studio")).toBeNull();
  expect(app.texts()).toContain("Signed out on this device. The server could not confirm revocation.");
});

test("account deletion submits once on Enter and relocalizes a refusal without restoring the password",async()=>{
  const app=await open("./Account.fixture.tsx",{platform:"windows",width:1050,height:1180});
  await app.press("id:delete-account-one");
  await app.type("id:account-password-one","incorrect");
  await app.keyboard.press("enter");
  await app.wait(80);
  expect(app.value("id:account-password-one")).toBe("");
  expect(app.texts()).toContain("That password is not right. Nothing was deleted.");
  await app.keyboard.press("f7");
  expect(app.texts()).toContain("\u5bc6\u7801\u4e0d\u6b63\u786e\u3002\u6ca1\u6709\u5220\u9664\u4efb\u4f55\u5185\u5bb9\u3002");
  expect(app.value("id:account-password-one")).toBe("");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("Attempts: 1");
  expect(app.enabled("id:account-erase-one")).toBe(false);
});

test("account deletion clears refused passwords, explains ownership blocks and removes only a confirmed membership",async()=>{
  const app=await open("./Account.fixture.tsx",{platform:"windows",width:1050,height:1180});
  await app.press("id:delete-account-one");
  expect(app.enabled("id:account-erase-one")).toBe(false);
  await app.type("id:account-password-one","cancel");
  await app.press("id:account-delete-close-one");
  await app.keyboard.press("enter");
  expect(app.value("id:account-password-one")).toBe("");
  await app.type("id:account-password-one","incorrect");
  await app.press("id:account-erase-one");
  await app.wait(60);
  expect(app.value("id:account-password-one")).toBe("");
  expect(app.texts()).toContain("That password is not right. Nothing was deleted.");
  await app.type("id:account-password-one","blocked");
  await app.press("id:account-erase-one");
  await app.wait(60);
  expect(app.texts()).toContain("Studio: other people use it and you are its only owner");
  expect(app.layout("id:account-password-one")).toBeNull();
  await app.press("id:account-delete-close-one");
  await app.press("id:delete-account-one");
  await app.type("id:account-password-one","confirmed");
  await app.press("id:account-erase-one");
  await app.wait(60);
  expect(app.texts()).toContain("Your account on example.invalid was deleted.");
  expect(app.layout("id:delete-account-one")).toBeNull();
});

test("account approvals reject foreign links and review the fingerprint before approving or denying",async()=>{
  const app=await open("./Account.fixture.tsx",{platform:"windows",width:1050,height:720});
  await app.press("id:signin-request-one");
  await app.type("id:signin-code","https://wrong.invalid/device?user_code=ABCD1234");
  await app.press("id:signin-review");
  await app.waitUntil(()=>app.texts().some(text=>text.includes("That link is for wrong.invalid")));
  await app.press("id:signin-close");
  await app.press("id:signin-request-one");
  await app.type("id:signin-code","https://example.invalid/device?user_code=ABCD1234");
  await app.press("id:signin-review");
  await app.waitFor("id:signin-deny");
  expect(app.texts()).toContain("456-789");
  expect(app.texts()).toContain("ABCD-1234");
  await app.keyboard.press("f7");
  expect(app.texts()).toContain("桌面应用");
  expect(app.texts()).toContain("456-789");
  await app.press("id:signin-deny");
  await app.waitUntil(()=>app.texts().includes("已拒绝登录"));
  await app.press("id:signin-another");
  await app.type("id:signin-code","abcd-1234");
  await app.press("id:signin-review");
  await app.waitFor("id:signin-approve");
  await app.press("id:signin-approve");
  await app.waitUntil(()=>app.texts().includes("已批准登录"));
});

test("account picture handles a failed upload and uses the server preview after replace and remove",async()=>{
  const app=await open("./Account.fixture.tsx",{platform:"windows",width:1050,height:820});
  await app.press("id:picture-one");
  await app.waitUntil(()=>app.texts().some(s=>s.includes("Upload refused")));
  await app.press("id:picture-one");
  await app.waitFor("id:remove-picture-one");
  expect(app.texts()).toContain("Replace");
  await app.press("id:remove-picture-one");
  await app.waitUntil(()=>app.texts().includes("Upload a picture"));
  expect(app.layout("id:remove-picture-one")).toBeNull();
});

const authPage=()=>open("./ProviderAuth.fixture.tsx",{platform:"windows",width:1050,height:1700,clock:{}});

test("provider authentication retries a refused profile without silently dropping its key",async()=>{
  const app=await authPage();
  await app.wait(80);
  await app.press("id:auth-open");
  await app.type("id:auth-name","Proxy");
  await app.type("id:auth-token","dummy");
  await app.press("id:conflict");
  await app.press("id:auth-add");
  await app.wait(100);
  expect(app.texts().join(" ")).toContain("Settings changed elsewhere");
  await app.press("id:auth-add");
  await app.wait(80);
  expect(app.texts()).toContain("local|desk|claude|write|peer|cli|-|Empty:/Work:old-id/Proxy:|1|false");
});

test("provider authentication sends the secret only with the new profile and selects the first usable connection",async()=>{
  const app=await authPage();
  await app.wait(80);
  await app.press("id:auth-open");
  await app.type("id:auth-name","Proxy");
  await app.type("id:auth-token","dummy");
  await app.type("id:auth-models","one, two, ");
  await app.press("id:auth-add");
  await app.wait(80);
  expect(app.texts()).toContain("local|desk|claude|write|v1|cli|-|Empty:/Work:old-id/Proxy:one,two|1|false");
  expect(app.value("id:auth-token")).toBe("");
  await app.press("id:auth-profile");
  await app.wait(80);
  expect(app.texts()).toContain("local|desk|claude|write|next|profile|work|Empty:/Work:old-id/Proxy:one,two|0|false");
  await app.press("id:auth-remove-work");
  await app.wait(80);
  expect(app.texts().join(" ")).toContain("|profile|p-");
});

test("provider authentication discovers only on the selected machine and retries with peer changes intact",async()=>{
  const app=await authPage();
  await app.press("id:worker");
  await app.wait(80);
  await app.press("id:conflict");
  await app.press("id:auth-ask-work");
  await app.wait(120);
  expect(app.texts().join(" ")).toContain("Settings changed elsewhere");
  expect(app.texts().join(" ")).toContain("Changed by peer");
  await app.press("id:auth-ask-work");
  await app.wait(120);
  expect(app.texts()).toContain("relay|worker|claude|write|peer|cli|-|Changed by peer:/Work:latest|0|false");
  expect(app.texts().join(" ")).toContain("the first 1 fit on a profile");
});

test("provider authentication shows the CLI fallback, live test and summaries only when supported",async()=>{
  const app=await authPage();
  await app.wait(80);
  await app.press("id:auth-settings-file");
  await app.wait(60);
  expect(app.texts().join(" ")).toContain("fall back to the login");
  expect(app.texts().join(" ")).toContain("user@example.invalid");
  await app.press("id:auth-test");
  await app.wait(80);
  expect(app.texts()).toContain("A test message worked via settings-file · today");
  await app.press("id:auth-summaries");
  await app.wait(80);
  expect(app.texts()).toContain("local|desk|claude|summaries");
  await app.press("id:auth-open");
  await app.type("id:auth-token","dummy");
  await app.press("id:worker");
  await app.wait(80);
  await app.press("id:auth-open");
  expect(app.value("id:auth-token")).toBe("");
  await app.press("id:viewer");
  expect(app.texts()).not.toContain("Test");
});

test("machine model settings preserve a refused addition until a fresh version arrives",async()=>{
  const app=await open("./ModelSettings.fixture.tsx",{platform:"windows",width:1120,height:1500,clock:{}});
  await app.wait(100);
  await app.type("id:custom-id","new-id");
  await app.press("id:conflict");
  await app.press("id:custom-add");
  await app.wait(100);
  expect(app.value("id:custom-id")).toBe("new-id");
  await app.press("id:custom-add");
  await app.wait(100);
  expect(app.texts()).toContain("local|desk|claude|changed|keep|private=Private model,peer=Peer addition,new-id=");
  expect(app.value("id:custom-id")).toBe("");
});

test("machine model settings preserve named custom ids across default changes and accept a pinned alias target",async()=>{
  const app=await open("./ModelSettings.fixture.tsx",{platform:"windows",width:1120,height:1170,clock:{}});
  await app.wait(100);
  expect(app.texts()).toContain("obsolete (not offered here any more)");
  await app.press("id:model-default");
  await app.press("id:model-option-sonnet");
  await app.wait(100);
  expect(app.texts()).toContain("local|desk|claude|v1|sonnet|private=Private model");
  await app.type("id:custom-name","Pinned");
  await app.type("id:custom-id","claude-sonnet-4-5");
  await app.press("id:custom-add");
  await app.wait(80);
  expect(app.texts()).toContain("local|desk|claude|write1|keep|private=Private model,claude-sonnet-4-5=Pinned");
  await app.press("id:model-default");
  await app.press("id:model-none");
  await app.wait(80);
  expect(app.texts()).toContain("local|desk|claude|write2||private=Private model,claude-sonnet-4-5=Pinned");
});

test("machine model settings reject duplicate advertised ids and recover a refused write without losing peer changes",async()=>{
  const app=await open("./ModelSettings.fixture.tsx",{platform:"windows",width:1120,height:1170,clock:{}});
  await app.press("id:worker");
  await app.wait(80);
  await app.type("id:custom-id","sonnet");
  await app.press("id:custom-add");
  expect(app.texts()).toContain("sonnet is already listed for Claude.");
  expect(app.texts()).toContain("No writes");
  await app.press("id:conflict");
  await app.press("id:remove-private");
  await app.wait(100);
  expect(app.texts().join(" ")).toContain("Settings changed elsewhere");
  expect(app.texts()).toContain("Peer addition");
  await app.press("id:remove-private");
  await app.wait(80);
  expect(app.texts()).toContain("relay|worker|claude|changed|keep|peer=Peer addition");
  await app.press("id:viewer");
  await app.press("id:refresh-models");
  await app.wait(80);
  expect(app.texts()).toContain("relay refresh claude");
});

test("provider CLI update reviews process and chat identities before sending exactly the approved plan",async()=>{
  const app=await open("./ProviderAccounts.fixture.tsx",{platform:"windows",width:1120,height:1200,clock:{}});
  await app.wait(80);
  await app.press("id:cli-plan");
  await app.wait(80);
  expect(app.texts()).toContain("untitled-chat");
  expect(app.texts()).toContain("PID 55");
  expect(app.texts()).toContain("D:/Project");
  expect(app.texts()).toContain("claude update");
  await app.press("id:cli-cancel");
  expect(app.texts()).toContain("local:desk:read:claude:");
  await app.press("id:cli-plan");
  await app.wait(80);
  await app.press("id:cli-confirm");
  await app.wait(50);
  expect(app.texts()).toContain("Working");
  expect(app.texts()).toContain("local:desk:only-this-process:untitled-chat");
  await app.wait(200);
  expect(app.texts().includes("Legacy output")).toBe(false);
  expect(app.texts().join(" ")).toContain("could not be closed: 55");
  expect(app.texts().join(" ")).toContain("old version: 66");
  await app.press("id:cli-close");
  expect(app.layout("id:cli-close")).toBeNull();
});

test("provider CLI update drops a stale plan and shows nonstreaming output on a relay machine",async()=>{
  const app=await open("./ProviderAccounts.fixture.tsx",{platform:"windows",width:1120,height:1200,clock:{}});
  await app.wait(80);
  await app.press("id:cli-plan");
  await app.press("id:remote");
  await app.wait(80);
  expect(app.layout("id:cli-confirm")).toBeNull();
  await app.press("id:fallback");
  await app.press("id:cli-plan");
  await app.wait(80);
  await app.press("id:cli-confirm");
  await app.wait(200);
  expect(app.texts()).toContain("Legacy output");
  expect(app.texts()).toContain("relay:lab:only-this-process:untitled-chat");
});

test("coding-provider failed discovery hides account and restart actions until retry",async()=>{
  const app=await open("./ProviderAccounts.fixture.tsx",{platform:"windows",width:1120,height:1200,clock:{}});
  await app.press("id:models-codex");
  await app.press("id:failed");
  await app.press("id:remote");
  await app.wait(80);
  expect(app.texts().join(" ")).toContain("Provider read failed");
  expect(app.layout("id:restart-codex")).toBeNull();
  expect(app.layout("id:account-refresh")).toBeNull();
  await app.press("id:ready");
  await app.press("id:provider-retry");
  await app.wait(80);
  expect(app.texts()).toContain("Team relay");
});

test("coding-provider browse commits the chosen file but discards a late result for another vendor",async()=>{
  const app=await open("./ProviderAccounts.fixture.tsx",{platform:"windows",width:1120,height:1200,clock:{}});
  await app.wait(80);
  await app.press("id:provider-path");
  await app.press("id:slow");
  await app.press("id:provider-browse");
  await app.press("id:models-codex");
  await app.wait(900);
  expect(app.texts()).toContain("No executable writes");
  await app.press("id:ready");
  await app.press("id:models-claude");
  await app.press("id:provider-path");
  await app.press("id:provider-browse");
  await app.wait(80);
  expect(app.texts()).toContain("local:desk:claude:path:D:/Apps/claude.exe:v1");
});

test("coding-provider path stays a draft until Enter or browse and missing executables gate accounts",async()=>{
  const app=await open("./ProviderAccounts.fixture.tsx",{platform:"windows",width:1120,height:1200,clock:{}});
  await app.wait(80);
  await app.press("id:provider-path");
  await app.type("id:provider-path-input","D:/Apps/claude.exe");
  expect(app.texts()).toContain("No executable writes");
  await app.keyboard.press("enter");
  await app.wait(80);
  expect(app.texts()).toContain("local:desk:claude:path:D:/Apps/claude.exe:v1");
  expect(app.texts()).toContain("v2.1.400");
  await app.press("id:missing");
  await app.press("id:remote");
  await app.wait(80);
  expect(app.texts().join(" ")).toContain("Authentication and models appear here once KAX can find Claude.");
  expect(app.layout("id:account-create")).toBeNull();
});

test("coding-provider accounts apply creation, selection, quota, ambient login and retirement to the chosen machine",async()=>{
  const app=await open("./ProviderAccounts.fixture.tsx",{platform:"windows",width:1120,height:1050,clock:{}});
  await app.wait(80);
  expect(app.texts()).toContain("Team local");
  expect(app.texts().includes("Other vendor")).toBe(false);
  await app.press("id:remote");
  await app.wait(80);
  expect(app.texts()).toContain("Team relay");
  await app.type("id:account-name","  Studio Login  ");
  await app.press("id:account-create");
  await app.wait(80);
  expect(app.texts()).toContain("relay:lab:create:claude:Studio Login");
  expect(app.texts()).toContain("Studio Login");
  await app.press("id:account-select");
  await app.wait(80);
  expect(app.texts()).toContain("Selected for future chats");
  await app.press("id:account-quota");
  await app.wait(80);
  expect(app.texts()).toContain("week: 42% used");
  expect(app.texts().join(" ")).toContain("Stale");
  await app.press("id:account-ambient");
  await app.wait(80);
  expect(app.texts()).toContain("Future chats use the ambient CLI login");
  await app.press("id:account-retire");
  await app.wait(80);
  expect(app.texts()).toContain("Retired");
});

test("coding-provider accounts discard stale snapshots and clear private names on denial or ownership loss",async()=>{
  const app=await open("./ProviderAccounts.fixture.tsx",{platform:"windows",width:1120,height:1050,clock:{}});
  await app.wait(80);
  await app.press("id:slow");
  await app.press("id:account-refresh");
  await app.press("id:ready");
  await app.press("id:remote");
  await app.wait(900);
  expect(app.texts()).toContain("Team relay");
  expect(app.texts().includes("Team local")).toBe(false);
  await app.press("id:denied");
  await app.press("id:account-refresh");
  await app.wait(80);
  expect(app.texts().includes("Team relay")).toBe(false);
  expect(app.texts()).toContain("Only this machine’s owner can read or manage these accounts.");
  await app.press("id:ready");
  await app.press("id:account-refresh");
  await app.wait(80);
  expect(app.texts()).toContain("Team relay");
  await app.press("id:revoke");
  expect(app.texts().includes("Team relay")).toBe(false);
  expect(app.layout("id:account-create")).toBeNull();
});

test("coding-provider accounts reject wrong-source and wrong-machine replies and time out",async()=>{
  const app=await open("./ProviderAccounts.fixture.tsx",{platform:"windows",width:1120,height:1050,clock:{}});
  await app.press("id:spoof");
  await app.press("id:remote");
  await app.wait(10100);
  expect(app.texts().includes("Team relay")).toBe(false);
  expect(app.texts().join(" ")).toContain("account request timed out");
  await app.press("id:models-gemini");
  expect(app.texts().join(" ")).toContain("support is experimental");
  expect(app.layout("id:account-refresh")).toBeNull();
});

test("coding-provider Codex restart requires confirmation and reports the result only on that machine",async()=>{
  const app=await open("./ProviderAccounts.fixture.tsx",{platform:"windows",width:1120,height:1050,clock:{}});
  await app.press("id:models-codex");
  await app.wait(80);
  await app.press("id:restart-codex");
  expect(app.texts().join(" ")).toContain("Active turns on that daemon may be interrupted.");
  await app.press("id:restart-cancel");
  expect(app.texts()).toContain("local:desk:read:codex:");
  await app.press("id:restart-codex");
  await app.press("id:restart-confirm");
  await app.wait(80);
  expect(app.texts()).toContain("Codex app-server daemon restarted.");
  await app.press("id:remote");
  expect(app.texts().includes("Codex app-server daemon restarted.")).toBe(false);
  await app.wait(80);
  await app.press("id:failed");
  await app.press("id:restart-codex");
  await app.press("id:restart-confirm");
  await app.wait(80);
  expect(app.texts()).toContain("Daemon refused");
});

test("plugin store reserves provider artwork for the matching built-in and falls back by contribution",async()=>{
  const app=await open("./PluginInstall.fixture.tsx",{platform:"windows",width:1080,height:900});
  await app.press("id:art");
  expect(app.layout("id:provider-icon-codex")).not.toBeNull();
  expect(app.layout("id:plugin-glyph-demo.paint-canvas")).not.toBeNull();
  expect(app.layout("id:plugin-kind-demo.layout-editor")).not.toBeNull();
});

test("plugin store reserves package artwork for the selected host when switching from the catalog",async()=>{
  const app=await open("./PluginInstall.fixture.tsx",{platform:"windows",width:1080,height:900});
  await app.wait(60);
  expect(app.layout("id:plugin-art-demo.paint")).not.toBeNull();
  await app.press("id:assets");
  expect(app.texts()).toContain("local:desk:demo.paint:icon.svg");
  await app.press("id:plugin-machine");
  await app.press("id:plugin-machine-worker");
  await app.wait(420);
  expect(app.texts()).toContain("relay:worker:demo.paint:icon.png");
  expect(app.layout("id:plugin-art-demo.paint")).toBeNull();
  expect(app.layout("id:plugin-kind-demo.paint-editor")).not.toBeNull();
  await app.press("id:plugin-machine");
  await app.press("id:plugin-machine-desk");
  await app.wait(420);
  expect(app.layout("id:plugin-art-demo.paint")).not.toBeNull();
});

test("plugin package binds pending permission answers even with no UI and keeps bundled themes local",async()=>{
  const app=await open("./PluginInstall.fixture.tsx",{platform:"windows",width:1080,height:900});
  await app.press("id:theme");
  expect(app.layout("id:uninstall-demo.paint")).toBeNull();
  await app.press("id:disable-demo.paint");
  expect(app.texts()).toContain("None");
  await app.waitFor("id:enable-demo.paint");
  await app.press("id:held");
  await app.press("id:enable-demo.paint");
  await app.waitUntil(()=>app.texts().includes("local:desk:held1:true"));
  await app.waitFor("id:disable-demo.paint");
});

test("plugin package switches affect one machine while uninstall only changes app availability",async()=>{
  const app=await open("./PluginInstall.fixture.tsx",{platform:"windows",width:1080,height:900});
  await app.press("id:switch");
  await app.press("id:disable-demo.paint");
  await app.waitFor("id:enable-demo.paint");
  expect(app.texts()).toContain("local:desk::false");
  await app.press("id:plugin-machine");
  await app.press("id:plugin-machine-worker");
  await app.press("id:enable-demo.paint");
  await app.waitFor("id:disable-demo.paint");
  expect(app.texts()).toContain("relay:worker::true");
  await app.press("id:member");
  expect(app.enabled("id:disable-demo.paint")).toBe(false);
  await app.press("id:read-only");
  expect(app.enabled("id:disable-demo.paint")).toBe(false);
  await app.press("id:uninstall-demo.paint");
  expect(app.enabled("id:install-demo.paint")).toBe(false);
  expect(app.texts()).toContain("relay:worker::true");
});

test("plugin package rejects a substituted, withdrawn or assetless release before confirmation",async()=>{
  const app=await open("./PluginInstall.fixture.tsx",{platform:"windows",width:1080,height:900,clock:{}});
  await app.wait(50);
  for(const [mode,reason] of [["mismatch","different package"],["missing","no archive"],["yanked","withdrawn"]]){
    await app.press("id:"+mode);
    await app.press("id:get-demo.paint");
    await app.wait(50);
    expect(app.texts().join(" ")).toContain(reason);
    expect(app.layout("id:package-accept")).toBeNull();
  }
  await app.press("id:slow");
  await app.press("id:get-demo.paint");
  await app.press("id:plugin-machine");
  await app.press("id:plugin-machine-worker");
  await app.wait(950);
  expect(app.layout("id:package-accept")).toBeNull();
  expect(app.layout("id:add-file")).toBeNull();
  expect(app.texts()).toContain("None");
});

test("plugin package registry confirmation discloses digest and permissions and sends a question-bound decline",async()=>{
  const app=await open("./PluginInstall.fixture.tsx",{platform:"windows",width:1080,height:900,clock:{}});
  await app.wait(50);
  await app.press("id:get-demo.paint");
  await app.wait(50);
  expect(app.texts()).toContain("a".repeat(64));
  expect(app.texts()).toContain("Network");
  expect(app.texts().join(" ")).toContain("same access as the daemon");
  expect(app.texts()).toContain("None");
  await app.press("id:package-accept");
  await app.wait(120);
  expect(app.texts()).toContain("local:desk:registry:");
  expect(app.texts()).toContain("Leave it off");
  expect(app.texts()).toContain("Network");
  await app.press("id:package-decline");
  await app.wait(120);
  expect(app.texts()).toContain("local:desk:q1:false");
  expect(app.layout("id:package-accept")).toBeNull();
});

test("plugin package permission refusal allows closing the pending question without resubmitting",async()=>{
  const app=await open("./PluginInstall.fixture.tsx",{platform:"windows",width:1080,height:900,clock:{}});
  await app.press("id:fail");
  await app.press("id:add-file");
  await app.wait(50);
  await app.press("id:package-accept");
  await app.wait(120);
  expect(app.texts()).toContain("demo.paint");
  await app.press("id:package-decline");
  expect(app.texts()).toContain("Permission reply refused");
  await app.press("id:package-close");
  expect(app.layout("id:package-accept")).toBeNull();
  expect(app.texts()).toContain("local:desk:path:");
});

test("plugin package file confirmation reports unknown permission changes without implying withdrawal",async()=>{
  const app=await open("./PluginInstall.fixture.tsx",{platform:"windows",width:1080,height:900,clock:{}});
  await app.press("id:unknown");
  await app.press("id:add-file");
  await app.wait(50);
  expect(app.texts()).toContain("KAX will read and unpack it on Local.");
  await app.press("id:package-accept");
  await app.wait(120);
  expect(app.texts()).toContain("local:desk:path:");
  expect(app.texts().join(" ")).toContain("cannot show you what it declares");
  expect(app.texts().join(" ").includes("no longer asks")).toBe(false);
});

test("plugin package local file cancellation, URL refusal and remote permission confirmation",async()=>{
  const app=await open("./PluginInstall.fixture.tsx",{platform:"windows",width:1080,height:900,clock:{}});
  await app.press("id:add-file");
  await app.wait(50);
  expect(app.texts()).toContain("paint.tgz");
  await app.press("id:package-decline");
  expect(app.texts()).toContain("None");
  await app.press("id:removed");
  await app.press("id:plugin-machine");
  await app.press("id:plugin-machine-worker");
  await app.press("id:add-url");
  await app.type("id:package-url","file:///C:/paint.tgz");
  expect(app.value("id:package-url")).toBe("file:///C:/paint.tgz");
  await app.press("id:package-submit");
  expect(app.texts()).toContain("Only http and https URLs can be added.");
  await app.press("id:package-cancel");
  await app.press("id:add-url");
  await app.type("id:package-url","https://example.org/paint.tgz");
  await app.press("id:package-submit");
  expect(app.texts()).toContain("KAX will download and unpack it on Worker.");
  await app.press("id:package-accept");
  await app.wait(120);
  expect(app.texts()).toContain("relay:worker:url:");
  expect(app.texts().join(" ")).toContain("no longer asks");
  await app.press("id:package-accept");
  await app.wait(120);
  expect(app.texts()).toContain("relay:worker:q1:true");
});

test("relay roster drops only offline machine inventory and replay while retaining unsent text",async()=>{
  const {store,relay,roster}=connectedStore();
  const a=store.remoteMachines()[0];
  const b={...a,machineId:"b",name:"Beta"};
  store.remoteMachines.set([a,b]);
  store.machineFilter.set("all");
  relay.emit({type:"project.list.result",sourceMachineId:"b",projects:[
    {projectId:"alpha",machineId:"b",name:"Beta",path:"/repo"},
  ]});
  relay.emit({type:"session.list.result",sourceMachineId:"b",sessions:[
    {sessionId:"other",machineId:"b",vendor:"codex",cwd:"/repo",lastSeq:0},
  ]});
  store.selectSession("chat");
  store.composerDraft.set("unsent");
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:1,event:{kind:"user_message",data:{text:"Before"}}});
  let online=false;
  let fail=false;
  Object.assign(relay,{
    refreshMachines:async()=>{
      if(fail) {roster();throw Error("Unavailable");}
      if(online) roster();
      return JSON.stringify({machines:[{...a,online},b]});
    },
    orgTree:async()=>JSON.stringify({workspaces:[]}),
    machineAccess:async()=>"[]",
  });
  await store.refreshRelayMachines();
  expect(store.sessions().map(s=>s.sessionId)).toEqual(["other"]);
  expect(store.projects().map(p=>p.machineId)).toEqual(["b"]);
  expect(store.selectedSessionId()).toBeNull();
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:2,event:{kind:"user_message",data:{text:"Late"}}});
  roster();
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[
    {projectId:"alpha",machineId:"a",name:"Alpha",path:"/repo"},
  ]});
  expect(store.sessions().map(s=>s.sessionId)).toEqual(["other"]);
  expect(store.projects().map(p=>p.machineId)).toEqual(["b"]);
  fail=true;
  await store.refreshRelayMachines();
  expect(store.sessions().map(s=>s.sessionId)).toEqual(["other"]);
  fail=false;
  online=true;
  await store.refreshRelayMachines();
  expect(store.sessions().map(s=>s.sessionId)).toContain("chat");
  store.selectSession("chat");
  await new Promise(resolve=>setTimeout(resolve,60));
  expect(store.activeTranscript().entries.length).toBe(0);
  expect(store.composerDraft()).toBe("unsent");
  Object.assign(relay,{refreshMachines:async()=>JSON.stringify({machines:[b]})});
  await store.refreshRelayMachines();
  expect(store.sessions().map(s=>s.sessionId)).toEqual(["other"]);
});

test("relay dial retries an online host once per failure and cancels cleared and replaced attempts",async()=>{
  const {store,relay}=connectedStore();
  const attempts:string[]=[];
  const roster=JSON.stringify({machines:store.remoteMachines()});
  Object.assign(relay,{
    refreshMachines:async()=>{attempts.push("refresh");return roster;},
    connectAccount:async()=>roster,
    orgTree:async()=>JSON.stringify({workspaces:[]}),
    machineAccess:async()=>"[]",
  });
  const fail=()=>relay.emit({type:"nsh.relay.dial",machineId:"a",
    failure:{attempts:1,reason:"Timeout",retryAfter:Date.now()+40}});
  const settle=()=>new Promise(resolve=>setTimeout(resolve,120));
  fail();
  await settle();
  expect(attempts).toEqual(["refresh"]);
  fail();
  relay.emit({type:"nsh.relay.dial",machineId:"a",failure:null});
  await settle();
  expect(attempts).toEqual(["refresh"]);
  fail();
  await store.connectRelay("different");
  await settle();
  expect(store.dialFailures().a).toBeUndefined();
  expect(attempts).toEqual(["refresh"]);
  fail();
  relay.emit({type:"nsh.relay.state",state:"disconnected"});
  expect(store.dialFailures().a).toBeUndefined();
});

test("relay dial backs off on roster errors but still accepts manual Connect",async()=>{
  const {store,relay}=connectedStore();
  let count=0;
  Object.assign(relay,{
    refreshMachines:async()=>{
      if(++count===1) throw Error("Roster unavailable");
      relay.emit({type:"nsh.relay.dial",machineId:"a",failure:null});
      return JSON.stringify({machines:store.remoteMachines()});
    },
    orgTree:async()=>JSON.stringify({workspaces:[]}),
    machineAccess:async()=>"[]",
  });
  relay.emit({type:"nsh.relay.dial",machineId:"a",failure:{attempts:1,reason:"Timeout",retryAfter:Date.now()}});
  await new Promise(resolve=>setTimeout(resolve,100));
  expect(count).toBe(1);
  expect(store.relayError()).toBe("Roster unavailable");
  await store.refreshRelayMachines();
  expect(count).toBe(2);
  expect(store.relayError()).toBeNull();
  expect(store.dialFailures().a).toBeUndefined();
});

test("relay plugin replies can arrive immediately on first connection and when a host joins",async()=>{
  const {store,relay}=connectedStore();
  const roster=(joined:boolean)=>JSON.stringify({accountId:"one",relayUrl:"https://work.invalid",
    machines:(joined?["west","east","new"]:["west","east"]).map(id=>({
      machineId:id,name:id,online:id==="west" || joined,capabilities:[]}))});
  Object.assign(relay,{
    connectAccount:async()=>roster(false),
    refreshMachines:async()=>roster(true),
    orgTree:async()=>JSON.stringify({workspaces:[]}),
    machineAccess:async()=>"[]",
    readPlugins:(id:string)=>relay.emit({type:"machine.plugins.result",sourceMachineId:id,
      plugins:[{enabled:true,manifest:{id:"demo."+id,name:id,version:"1.0.0",engines:{kax:"*"},contributions:[],permissions:[]}}]}),
  });
  await store.connectRelay("one");
  expect(store.machinePlugins().west?.[0].manifest.id).toBe("demo.west");
  expect(store.machinePlugins().east).toBeUndefined();
  await store.refreshRelayMachines();
  expect(store.machinePlugins().east?.[0].manifest.id).toBe("demo.east");
  expect(store.machinePlugins().new?.[0].manifest.id).toBe("demo.new");
});

test("registry catalog seeds installs only once and clears relay rosters on disconnect",async()=>{
  const {store,local,relay}=connectedStore();
  Object.assign(relay,{disconnect:async()=>{}});
  const roster=(id:string)=>({type:"machine.plugins.result",machineId:"local",
    plugins:[{enabled:true,manifest:{id,name:id,version:"1.0.0",engines:{kax:"*"},contributions:[],permissions:[]}}]});
  local.emit(roster("demo.first"));
  local.emit({type:"daemon.info.result",machineId:"desktop"});
  expect(store.machinePlugins().desktop?.[0].manifest.id).toBe("demo.first");
  // The tolerant reader keeps valid siblings, and reports a malformed entry as unreadable.
  const mixed=roster("demo.first");
  local.emit({...mixed,plugins:[...mixed.plugins,{enabled:true}]});
  expect(store.pluginDetails("desktop")?.unreadable).toHaveLength(1);
  local.emit({...roster("ignored"),plugins:"malformed envelope"});
  relay.emit({...roster("demo.second"),sourceMachineId:"a"});
  expect(store.settings().installedPlugins).toContain("demo.first");
  expect(store.settings().installedPlugins).toContain("kax.core");
  expect(store.settings().installedPlugins?.includes("demo.second")).toBe(false);
  expect(store.machinePlugins().a[0].manifest.id).toBe("demo.second");
  await store.disconnectRelay();
  expect(Object.keys(store.machinePlugins())).toEqual(["desktop"]);
  expect(store.machinePlugins().desktop[0].manifest.id).toBe("demo.first");
});

test("registry catalog merges only the selected machine, with independent installed and official filters",async()=>{
  const app=await open("./Registry.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.wait(1700);
  expect(app.texts()).toContain("Official · 1");
  expect(app.texts()).toContain("Old source");
  expect(app.texts().includes("Duplicate")).toBe(false);
  expect(app.texts().includes("Worker copy")).toBe(false);
  expect(app.texts().includes("No plugin roster received yet")).toBe(false);
  await app.press("id:plugin-machine");
  await app.press("id:plugin-machine-worker");
  expect(app.texts()).toContain("Worker copy");
  expect(app.texts().includes("Old source")).toBe(false);
  expect(app.texts()).toContain("Official · 2");
  expect(app.texts()).toContain("Installed · 1");
  await app.press("id:plugin-official");
  expect(app.texts().includes("Community")).toBe(false);
  expect(app.texts()).toContain("Worker copy");
  await app.press("id:plugin-installed");
  expect(app.texts()).toContain("Core");
  expect(app.texts().includes("Worker copy")).toBe(false);
  expect(app.texts()).toContain("Reads 1");
});

test("registry catalog distinguishes failures from empty results and allows retry without remount loops",async()=>{
  const app=await open("./Registry.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  expect(app.texts()).toContain("Reading the registry…");
  await app.press("id:offline");
  await app.wait(60);
  expect(app.texts()).toContain("The registry could not be reached.");
  await app.type("id:plugin-store-search-input","absent");
  expect(app.texts()).toContain("No plugins match “absent”.");
  await app.press("id:plugin-clear");
  expect(app.value("id:plugin-store-search-input")).toBe("");
  await app.press("id:toggle");
  await app.press("id:toggle");
  expect(app.texts()).toContain("Reads 2");
  await app.press("id:plugin-store-refresh-btn");
  await app.wait(60);
  expect(app.texts()).toContain("Reads 3");
  await app.press("id:malformed");
  await app.wait(60);
  expect(app.texts()).toContain("Error: malformed");
  await app.press("id:empty");
  await app.wait(60);
  expect(app.texts()).toContain("The registry lists no packages yet.");
});

test("registry catalog ignores the old source, debounces edits and reuses results when reopened",async()=>{
  const app=await open("./Registry.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:settings");
  await app.type("id:registry-url","/next");
  await app.wait(350);
  expect(app.texts()).toContain("Reads 1");
  await app.wait(300);
  expect(app.texts()).toContain("Reads 2");
  await app.press("id:machine-settings-close-btn");
  await app.wait(1800);
  expect(app.texts()).toContain("Updated source");
  expect(app.texts().includes("Old source")).toBe(false);
  await app.press("id:toggle");
  await app.press("id:toggle");
  expect(app.texts()).toContain("Reads 2");
  await app.type("id:plugin-store-search-input","missing");
  expect(app.texts().includes("Updated source")).toBe(false);
  expect(app.texts()).toContain("Reads 2");
});

test("registry catalog discards an invalid URL but commits a valid draft when leaving settings",async()=>{
  const app=await open("./Registry.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:settings");
  await app.type("id:registry-url","?q=bad");
  await app.wait(650);
  expect(app.texts().join(" ")).toContain("Remove any username");
  await app.press("id:machine-settings-close-btn");
  expect(app.texts()).toContain("Reads 1");
  await app.press("id:settings");
  expect(app.value("id:registry-url")).toBe("https://registry.invalid");
  await app.type("id:registry-url","/two");
  await app.press("id:machine-settings-close-btn");
  await app.wait(80);
  expect(app.texts()).toContain("Reads 2");
  expect(app.texts()).toContain("Updated source");
});

test("daemon address edits only affect the next local connection and clearing restores discovery",async()=>{
  const {store,local}=connectedStore();
  const calls:(string|null)[]=[];
  Object.assign(local,{connect:async(_dir:null,url:string|null)=>{
    calls.push(url);
    return JSON.stringify({url:url??"ws://127.0.0.1:9000"});
  }});
  await store.connect();
  store.updateSettings({daemonAddress:"ws://127.0.0.1:9010"});
  expect(store.daemonUrl()).toBe("ws://127.0.0.1:9000");
  expect(calls.length).toBe(1);
  await store.connect();
  store.updateSettings({daemonAddress:""});
  await store.connect();
  expect(calls).toEqual([null,"ws://127.0.0.1:9010",null]);
});

test("daemon address editor is shared with the collapsed connection settings in setup",async()=>{
  const app=await open("./QuickSetup.fixture.tsx",{platform:"windows",width:1100,height:920,clock:{}});
  await app.press("id:daemon");
  const field="id:daemon-address";
  const initial=app.value(field);
  await app.type(field,"/test");
  expect(app.texts()).toContain("Changes apply on next connect.");
  await app.press("id:setup-launch-daemon");
  await app.wait(100);
  await app.press("id:setup-step-engine");
  expect(app.layout(field)).toBeNull();
  await app.press("id:setup-address");
  expect(app.value(field)).toBe(initial+"/test");
});

test("local profile changes during a connection reach only the local daemon and survive reconnect",async()=>{
  const {store,local,relay}=connectedStore();
  const hello:string[]=[];
  Object.assign(local,{
    connect:async(_dir:null,_url:null,name:string)=>{hello.push("connect:"+name);return "{}";},
    renameLocal:(name:string)=>hello.push("local:"+name),
  });
  Object.assign(relay,{renameLocal:(name:string)=>hello.push("relay:"+name)});
  store.settings.set({...DEFAULT_SETTINGS,localDisplayName:"Alex"});
  const pending=store.connect();
  store.setLocalName(" Taylor ");
  await pending;
  store.setLocalName("Taylor ");
  store.setLocalName("  ");
  await store.connect();
  expect(hello).toEqual(["connect:Alex","local:Taylor","connect:Taylor"]);
});

test("local profile can retry a failed presence update without disconnecting",async()=>{
  const {store,local}=connectedStore();
  let retried="";
  Object.assign(local,{
    connect:async()=>"{}",
    renameLocal:()=>{throw Error("Cannot refresh presence");},
  });
  const pending=store.connect();
  store.updateSettings({localDisplayName:"Edited"});
  await pending;
  expect(store.connectionState()).toBe("connected");
  expect(store.connectionError()).toBeNull();
  expect(store.localNameProblem()).toBe("Cannot refresh presence");
  Object.assign(local,{renameLocal:(name:string)=>{retried=name;}});
  store.setLocalName("Edited");
  expect(retried).toBe("Edited");
  expect(store.localNameProblem()).toBe("");
});

test("local profile refreshes local presence with a trimmed name and updates the avatar",async()=>{
  const app=await open("./Account.fixture.tsx",{platform:"windows",width:1050,height:820});
  await app.type("id:local-display-name"," Taylor  ");
  await app.press("id:local-name-save");
  await app.waitUntil(()=>app.texts().includes("Hello: Alex Taylor"));
  expect(app.texts()).toContain("AT");
});

test("account identity reset warns before revocation, retries refusal, reports losses and acknowledges the fresh code",async()=>{
  const app=await open("./Account.fixture.tsx",{platform:"windows",width:1050,height:900});
  await app.press("id:recovery-retry-one");
  await app.waitFor("id:rotate-one");
  await app.press("id:reset-identity-one");
  expect(app.texts().some(s=>s.includes("cannot recover lost encrypted archives"))).toBe(true);
  await app.press("id:reset-cancel-one");
  expect(app.layout("id:reset-confirm-one")).toBeNull();
  await app.press("id:reset-identity-one");
  await app.press("id:reset-confirm-one");
  await app.waitUntil(()=>app.texts().includes("Reset refused"));
  await app.press("id:reset-confirm-one");
  await app.waitFor("id:recovery-saved-one");
  expect(app.texts().some(s=>s.includes("Revoked 2 other device(s), de-registered 3 machine(s), and tombstoned 4 archive(s)"))).toBe(true);
  expect(app.layout("id:reset-confirm-one")).toBeNull();
  await app.press("id:recovery-saved-one");
  await app.waitFor("id:rotate-one");
  expect(app.texts()).not.toContain("ABCD-EFGH-JKLM-NPQR");
});

test("account rotation requires consent and keeps the new code until saved and acknowledged",async()=>{
  const app=await open("./Account.fixture.tsx",{platform:"windows",width:1050,height:820});
  await app.press("id:recovery-retry-one");
  await app.waitFor("id:rotate-one");
  await app.press("id:rotate-one");
  expect(app.texts()).toContain("This does not help if your old code leaked.");
  await app.press("id:rotate-cancel-one");
  await app.press("id:rotate-one");
  await app.press("id:rotate-confirm-one");
  await app.waitUntil(()=>app.texts().includes("ABCD-EFGH-JKLM-NPQR"));
  await app.press("id:recovery-file-one");
  await app.waitUntil(()=>app.texts().includes("Saved."));
  expect(app.texts()).toContain("ABCD-EFGH-JKLM-NPQR");
  await app.press("id:recovery-saved-one");
  await app.waitFor("id:rotate-one");
  expect(app.texts().includes("ABCD-EFGH-JKLM-NPQR")).toBe(false);
});

test("account rotation resumes the unsaved code after reopening, including after a failed read",async()=>{
  const app=await open("./Account.fixture.tsx",{platform:"windows",width:1050,height:820});
  await app.press("id:recovery-retry-one");
  await app.waitFor("id:rotate-one");
  await app.press("id:rotate-one");
  await app.press("id:rotate-confirm-one");
  await app.waitFor("id:recovery-saved-one");
  await app.press("id:settings-nav-about");
  await app.press("id:settings-nav-account");
  await app.waitUntil(()=>app.texts().includes("Show unsaved recovery code"));
  await app.press("id:rotate-one");
  await app.waitUntil(()=>app.texts().includes("Could not verify code"));
  await app.press("id:rotate-one");
  await app.waitFor("id:recovery-saved-one");
  expect(app.texts()).toContain("ABCD-EFGH-JKLM-NPQR");
  await app.press("id:recovery-saved-one");
  await app.waitUntil(()=>app.texts().includes("Regenerate recovery code"));
});

test("account exports distinguish cancellation from saving and require consent before key export",async()=>{
  const app=await open("./Account.fixture.tsx",{platform:"windows",width:1050,height:820});
  await app.press("id:download-one");
  await app.waitUntil(()=>app.texts().includes("Nothing was saved."));
  await app.press("id:download-one");
  await app.waitUntil(()=>app.texts().includes("Your data was saved."));
  await app.press("id:recovery-retry-one");
  await app.waitFor("id:export-key-one");
  await app.press("id:export-key-one");
  expect(app.texts()).toContain("The exported file IS your account.");
  await app.press("id:cancel-key-one");
  await app.press("id:export-key-one");
  await app.press("id:save-key-one");
  await app.waitFor("id:export-key-one");
  expect(app.texts().some(s=>s.includes("Saved. Keep it"))).toBe(false);
  await app.press("id:export-key-one");
  await app.press("id:save-key-one");
  await app.waitUntil(()=>app.texts().some(s=>s.includes("Saved. Keep it")));
  await app.keyboard.press("f7");
  expect(app.texts()).toContain("\u4f60\u7684\u6570\u636e\u5df2\u4fdd\u5b58\u3002");
});

test("account approvals retry failures without losing the reviewed machine",async()=>{
  const app=await open("./Account.fixture.tsx",{platform:"windows",width:1050,height:720});
  await app.waitFor("id:recovery-retry-one");
  await app.press("id:recovery-retry-one");
  await app.waitFor("id:approve-one-new");
  expect(app.texts()).toContain("Secure mode");
  expect(app.texts()).toContain("123-456");
  await app.press("id:approve-one-new");
  await app.waitUntil(()=>app.texts().some(text=>text.includes("Could not approve")));
  expect(app.texts()).toContain("123-456");
  await app.press("id:approve-one-new");
  await app.waitUntil(()=>app.texts().some(text=>text.startsWith("Nothing else is waiting.")));
  expect(app.layout("id:approve-one-new")).toBeNull();
});

test("server menu sign-out drops cached history and queued text before signing in again",async()=>{
  const {store,relay,roster}=connectedStore();
  const account={accountId:"one",relayUrl:"https://one.invalid",userId:"me",displayName:"Alex",
    signedOut:false,hasSecretKey:true};
  store.relayAccounts.set([account]);
  store.relayAccountId.set(account.accountId);
  store.relayUrl.set(account.relayUrl);
  Object.assign(relay,{disconnect:async()=>{},signOut:async()=>true});
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",seq:1,event:{kind:"user_message",data:{text:"Private"}}});
  store.selectSession("chat");
  store.composerDraft.set("Unsent");
  let finish!:()=>void;
  const waiting=new Promise<void>(resolve=>{finish=resolve;});
  const originalKey=store.composerFiles.key();
  const reading=store.readComposerAttachments(async()=>{
    await waiting;
    return {files:[{id:"late",payload:"AA==",name:"private.txt",bytes:1}],error:"Private file"};
  });
  expect(store.attachmentReads()).toBe(1);
  await store.signOut(account);
  finish();
  await reading;
  store.relayState.set("connected");
  store.remoteMachines.set([{machineId:"a",name:"Alpha",online:true,capabilities:[]}]);
  store.relayAccounts.set([account]);
  store.relayAccountId.set(account.accountId);
  store.relayUrl.set(account.relayUrl);
  roster();
  store.selectSession("chat");
  expect(store.activeTranscript().entries.length).toBe(0);
  expect(store.composerDraft()).toBe("");
  expect(store.composerFiles.key()).toBe(originalKey);
  expect(store.composerFiles()).toEqual([]);
  expect(store.composerAttachError()).toBeNull();
});

test("server menu slow reply respects a later switch to Local",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1000,height:670});
  await app.press("id:rail-servers");
  await app.press("id:server-three");
  await app.press("id:rail-local-btn");
  await app.waitFor("id:rail-workspace-studio");
  expect(app.layout("id:workspace-home")).toBeNull();
});

test("remote experiment hides saved accounts without signing out",async()=>{
  const app=await open("./Account.fixture.tsx",{platform:"windows",width:1050,height:820});
  expect(app.layout("id:rail-fleet-btn")!==null).toBe(true);
  expect(app.layout("id:signin-request-one")!==null).toBe(true);
  await app.press("id:settings-nav-experiments");
  expect(app.texts()).toContain("Remote workspaces");
  expect(app.texts().includes("Auto-Register Discovered Folders")).toBe(false);
  expect(app.texts().includes("Show Summary Card on Open")).toBe(false);
  expect(app.texts()).toContain("Let plugins act without asking");
  expect(app.texts()).toContain("Experimental");
  await app.press("id:remote-features-switch");
  await app.press("id:settings-nav-account");
  expect(app.layout("id:signin-request-one")).toBeNull();
  expect(app.layout("id:rail-fleet-btn")).toBeNull();
  expect(app.texts().includes("Join server")).toBe(false);
  await app.press("id:settings-nav-experiments");
  await app.press("id:remote-features-switch");
  await app.press("id:settings-nav-account");
  expect(app.layout("id:signin-request-one")!==null).toBe(true);
});

test("remote experiment restores local navigation and ignores late relay events",async()=>{
  const {store,relay,roster}=connectedStore();
  let dials=0;
  let disconnects=0;
  Object.assign(relay,{disconnect:async()=>{disconnects++;},connectAccount:async()=>{dials++;return "{}";}});
  store.selectSession("chat");
  store.openSettings("experiments");
  await store.loadSettings(async()=>JSON.stringify({remoteFeaturesExperiment:"true"}));
  expect(disconnects).toBe(1);
  expect(store.machineFilter()).toBe("local");
  expect(store.settingsOpen()).toBe(true);
  expect(store.selectedSessionId()).toBeNull();
  roster();
  expect(store.sessions().length).toBe(0);
  await store.connectRelay("one",true);
  expect(dials).toBe(0);
  await store.loadSettings(async()=>JSON.stringify({remoteFeaturesExperiment:true}));
  expect(store.settings().remoteFeaturesExperiment).toBe(true);
  expect(dials).toBe(0);
});

test("remote experiment returns a draft behind Projects to Local",()=>{
  const {store,relay}=connectedStore();
  Object.assign(relay,{disconnect:async()=>{}});
  store.selectedSessionId.set(null);
  store.openNewChatDraft("/repo","a",undefined,"relay");
  store.openWorkspacePage("projects");
  store.settings.set({...store.settings(),remoteFeaturesExperiment:false});
  expect(store.spawnOrigin()).toBe("local");
  expect(store.machineFilter()).toBe("local");
});

test("remote experiment rejects a pending server switch after disable and re-enable",async()=>{
  const {store,relay}=connectedStore();
  let finish!:(raw:string)=>void;
  Object.assign(relay,{disconnect:async()=>{},connectAccount:()=>new Promise<string>(resolve=>{finish=resolve;})});
  store.switchWorkspace("local");
  store.draftText.set("Unsent local draft");
  const pending=store.connectRelay("second",true);
  store.settings.set({...store.settings(),remoteFeaturesExperiment:false});
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  finish(JSON.stringify({accountId:"second",machines:[{machineId:"late"}]}));
  await pending;
  expect(store.relayState()).toBe("disconnected");
  expect(store.remoteMachines()).toEqual([]);
  expect(store.draftText()).toBe("Unsent local draft");
});

test("server menu holds selection until the roster settles and respects opening Settings",async()=>{
  const {store,relay}=connectedStore();
  let resolve!:(value:string)=>void;
  let dialing=0;
  Object.assign(relay,{
    connectAccount:async(accountId:string)=>{
      dialing++;
      return JSON.stringify({accountId,relayUrl:"https://workspace.invalid",machines:[]});
    },
    orgTree:()=>new Promise<string>(done=>{resolve=done;}),
  });
  const pending=store.connectRelay("two",true);
  await Promise.resolve();
  await Promise.resolve();
  expect(store.relayState()).toBe("connected");
  expect(store.relayBusy()).toBe(true);
  await store.connectRelay("other");
  expect(dialing).toBe(1);
  store.openSettings("account");
  resolve(JSON.stringify({workspaces:[{workspaceId:"new",name:"New",role:"owner",projects:[]}]}));
  await pending;
  expect(store.relayBusy()).toBe(false);
  expect(store.settingsOpen()).toBe(true);
  expect(store.shared.selected()).toBe("");
});

test("server menu reconnect guard preserves the selected workspace in Settings",async()=>{
  const {store,relay}=connectedStore();
  let dials=0;
  Object.assign(relay,{connectAccount:async()=>{dials++;throw Error("Unexpected redial");}});
  store.relayState.set("connected");
  store.relayAccountId.set("one");
  store.shared.selected.set("studio");
  await store.connectRelay("one");
  expect(dials).toBe(0);
  expect(store.shared.selected()).toBe("studio");
});

test("workspace rail scrolls long rosters without losing Add or Settings",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1000,height:500});
  const y=(id:string)=>app.layout("id:"+id)!.y;
  expect(y("rail-fleet-btn")-y("rail-workspace-studio")).toBeLessThan(60);
  await app.press("id:many-workspaces");
  const add=y("rail-fleet-btn");
  expect(add+36).toBeLessThan(y("rail-approvals-btn"));
  expect(y("rail-settings-btn")+36).toBeLessThan(501);
  await app.scroll("id:rail-workspaces",1300);
  expect(y("rail-workspace-23")).toBeLessThan(add);
  expect(y("rail-fleet-btn")).toBe(add);
  await app.press("id:rail-fleet-btn");
  await app.waitFor("id:admission-name");
});

test("workspace rail keeps keyboard focus when settings refresh between Tab and Enter",async()=>{
  const app=await open("./Inbox.fixture.tsx",{platform:"windows",width:1000,height:740});
  await app.press("id:fail-attach");
  await app.keyboard.press("shift+tab");
  const before=app.accessibility("id:rail-settings-btn")?.name;
  await app.keyboard.press("f6");
  expect(app.accessibility("id:rail-settings-btn")?.name).not.toBe(before);
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("Settings opened");
});

test("workspace rail overlays without reflow, respects leave grace and holds an open dialog",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1000,height:740});
  const x=()=>app.layout("id:fixture-sidebar")!.x;
  expect(x()).toBe(60);
  await app.press("id:rail-pin");
  expect(x()).toBe(0);
  expect(app.layout("id:rail-settings-btn")).toBeNull();
  expect(app.layout("id:rail-edge")!.width).toBe(6);
  await app.hover("id:rail-edge");
  await app.hover("id:rail-local-btn");
  expect(x()).toBe(0);
  await app.hover("id:many-workspaces");
  await app.wait(160);
  await app.hover("id:rail-pin");
  await app.wait(180);
  expect(app.layout("id:rail-pin")).not.toBeNull();
  await app.hover("id:many-workspaces");
  await app.wait(340);
  expect(app.layout("id:rail-pin")).toBeNull();
  await app.keyboard.press("mod+alt+b");
  expect(x()).toBe(60);
  await app.keyboard.press("mod+alt+b");
  await app.hover("id:rail-edge");
  await app.press("id:rail-fleet-btn");
  await app.hover("id:admission-name");
  await app.wait(340);
  await app.type("id:admission-name","Wing");
  expect(app.enabled("id:admission-create")).toBe(true);
});

test("workspace rail keeps one workspace across two machines and opens it from Local",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1100,height:930});
  await app.press("id:rail-local-btn");
  await app.hover("id:rail-workspace-studio");
  await app.waitUntil(()=>app.texts().includes("North"));
  await app.press("id:rail-workspace-studio");
  await app.waitFor("id:workspace-home");
  await app.press("id:start-create-project");
  await app.waitFor("id:new-project-name");
  await app.press("id:project-machine");
  await app.waitFor("id:project-machine-east");
  await app.waitFor("id:project-machine-west");
});

test("workspace rail ignores an invitation accepted on an earlier account",async()=>{
  const {store,relay}=connectedStore();
  let finish!:(value:string)=>void;
  let refreshes=0;
  Object.assign(relay,{
    workspaceAdmission:()=>new Promise<string>(resolve=>{finish=resolve;}),
    orgTree:async()=>{refreshes++;return JSON.stringify({workspaces:[]});},
  });
  store.relayAccountId.set("one");
  store.relayUrl.set("https://one.invalid");
  const server=store.workspaceAdmission();
  const pending=server.run({kind:"accept",id:"inv1"});
  relay.emit({type:"nsh.relay.state",state:"disconnected"});
  store.relayAccountId.set("two");
  store.relayState.set("connected");
  finish(JSON.stringify({workspaceId:"first"}));
  await pending;
  expect(server.current()).toBe(false);
  expect(refreshes).toBe(0);
  expect(store.workspaceRequest()).toBe(false);
});

test("workspace rail navigates Create and Join by keyboard and retains the draft trust selection",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:960,height:760});
  await app.press("id:fixture-zh");
  await app.press("id:rail-fleet-btn");
  await app.press("id:admission-tab-create");
  await app.keyboard.press("right");
  await app.waitFor("id:accept-offer",{timeout:1500});
  expect(app.texts()).toContain("viewer · 由 inviter-42 邀请");
  expect(app.texts()).toContain("2 位成员");
  await app.keyboard.press("home");
  await app.type("id:admission-name","Wing");
  await app.press("id:admission-trusted");
  await app.keyboard.press("down");
  expect(app.accessibility("id:admission-private")?.checked).toBe("true");
  await app.press("id:admission-tab-create");
  await app.keyboard.press("end");
  expect(app.accessibility("id:admission-code")?.name).toBe("邀请链接或邀请码");
  await app.keyboard.press("right");
  await app.press("id:admission-create");
  await app.waitUntil(()=>app.texts().includes("create:private"));
});

test("workspace rail prevents duplicate names and sends the selected trust mode",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1100,height:930});
  await app.press("id:rail-fleet-btn");
  await app.type("id:admission-name"," nOrTh ");
  expect(app.texts()).toContain("“North” is already a workspace on this server.");
  expect(app.enabled("id:admission-create")).toBe(false);
  await app.type("id:admission-name"," Wing");
  await app.press("id:admission-private");
  await app.press("id:admission-create");
  await app.waitUntil(()=>app.texts().includes("create:private"));
});

test("markdown document keeps later edits dirty and cannot write to a different account",async()=>{
  const {store,relay}=connectedStore();
  const sent:string[]=[];
  let done!:(raw:string)=>void;
  Object.assign(relay,{
    readFile:async()=>JSON.stringify({path:"/notes.md",content:"initial",bytes:7,isBinary:false}),
    writeFile:(_m:string,_p:string,content:string)=>new Promise<string>(resolve=>{sent.push(content);done=resolve;}),
  });
  store.relayAccountId.set("first");
  await store.openFileInReference("/notes.md",undefined,"relay","a");
  const id=store.activeReferenceTab()!.id;
  store.updateFileTabContent(id,"first edit");
  const saving=store.saveFileTab(id);
  store.updateFileTabContent(id,"later edit");
  done("{}");
  await saving;
  const tab=store.activeReferenceTab();
  expect(tab?.kind==="file" && tab.savedContent).toBe("first edit");
  expect(tab?.kind==="file" && tab.content).toBe("later edit");
  store.relayAccountId.set("second");
  await store.saveFileTab(id);
  expect(sent).toEqual(["first edit"]);
});

test("markdown document previews the unsaved source on the same machine without another read",async()=>{
  const app=await open("./Preview.fixture.tsx",{platform:"windows",width:1000,height:720});
  await app.press("id:open-md");
  await app.waitFor("id:markdown-document");
  expect(app.texts()).toContain("Release notes");
  await app.press("id:copy-fence-0");
  await app.waitUntil(()=>app.clipboard()==="  const x = 1;");
  await app.press("id:markdown-source");
  await app.waitFor("id:reference-code-editor");
  await app.press("id:edit-md");
  await app.press("id:markdown-preview");
  await app.waitUntil(()=>app.texts().includes("Revised notes"));
  expect(app.texts()).toContain("Save *");
  expect(app.texts()).toContain("Reads: 1");
});

test("split preview scopes same paths by host and discards late replies after reopening",async()=>{
  const {store,local,relay}=connectedStore();
  const path="/repo/code.ts";
  let finish!:(raw:string)=>void;
  const response=(content:string)=>JSON.stringify({path,content,bytes:content.length,isBinary:false});
  Object.assign(local,{readFile:()=>new Promise<string>(resolve=>{finish=resolve;})});
  Object.assign(relay,{readFile:async()=>response("remote")});
  const pending=store.openFileInReference(path,undefined,"local","local");
  store.closeTab(store.activeReferenceTab()!.id);
  Object.assign(local,{readFile:async()=>response("reopened")});
  await store.openFileInReference(path,undefined,"local","local");
  await store.openFileInReference(path,undefined,"relay","a");
  finish(response("stale"));
  await pending;
  expect(store.referenceState().tabs.map(t=>t.kind==="file" && t.content)).toEqual(["reopened","remote"]);
});

test("split preview opens search with no chat and can inspect a finished subagent",async()=>{
  const app=await open("./Preview.fixture.tsx",{platform:"windows",width:1100,height:850});
  await app.press("id:preview-search");
  expect(app.texts()).toContain("search");
  await app.press("id:relay");
  await app.press("id:preview-child-child");
  await app.waitFor("id:ref-tab-subagent:child");
});

test("workspace files require an enabled editor, stay rooted, and revoke a live listing",async()=>{
  const app=await open("./SessionFiles.fixture.tsx",{platform:"windows",width:1200,height:720});
  expect(app.layout("id:open-files-btn")).toBeNull();
  await app.press("id:enable");
  await app.press("id:open-files-btn");
  await app.waitFor("id:entry-main.ts");
  expect(app.enabled("id:files-parent")).toBe(false);
  expect(app.layout("id:entry-outside")).toBeNull();
  await app.type("id:files-search","NOTES");
  expect(app.layout("id:entry-main.ts")).toBeNull();
  await app.press("id:files-refresh");
  await app.waitFor("id:entry-notes.md");
  expect(app.layout("id:entry-main.ts")).toBeNull();
  await app.press("id:block");
  expect(app.layout("id:entry-notes.md")).toBeNull();
  expect(app.texts()).toContain("Files is turned off on Local.");
});

test("workspace files retain local identity through discovery and allow backing out of denied reads",async()=>{
  const app=await open("./SessionFiles.fixture.tsx",{platform:"windows",width:1100,height:750});
  await app.press("id:enable");
  await app.press("id:open-files-btn");
  await app.waitFor("id:entry-private");
  await app.press("id:info");
  expect(app.texts()).toContain("private");
  await app.press("id:entry-private");
  await app.keyboard.press("enter");
  await app.waitUntil(()=>app.texts().includes("Access denied"));
  await app.press("id:files-parent");
  await app.waitFor("id:entry-main.ts");
});

test("workspace files in More discard late replies after an editor is blocked and re-enabled",async()=>{
  const app=await open("./SessionFiles.fixture.tsx",{platform:"windows",width:460,height:780});
  await app.press("id:enable");
  await app.press("id:hold");
  await app.press("id:session-header-more");
  await app.press("id:open-files-menu");
  await app.waitUntil(()=>app.texts().includes("Loading files…"));
  await app.press("id:block");
  await app.press("id:enable");
  await app.waitFor("id:entry-main.ts");
  await app.press("id:release");
  await app.wait(50);
  expect(app.layout("id:entry-stale")).toBeNull();
  expect(app.texts()).toContain("main.ts");
});

test("workspace files use remote Windows paths and open on the same machine",async()=>{
  const app=await open("./SessionFiles.fixture.tsx",{platform:"windows",width:1200,height:720});
  await app.press("id:west");
  await app.press("id:enable");
  await app.press("id:open-files-btn");
  await app.waitFor("id:entry-src");
  await app.press("id:entry-src");
  await app.keyboard.press("enter");
  await app.waitFor("id:files-root");
  expect(app.enabled("id:files-parent")).toBe(true);
  await app.press("id:entry-main.ts");
  await app.keyboard.press("enter");
  await app.waitUntil(()=>app.texts().includes("relay:west:C:/Repo/src/main.ts"));
});

test("split preview offers all-chat search without a chat and opens files on the chosen machine",async()=>{
  for (const source of ["local","relay"]) {
    const app=await open("./Preview.fixture.tsx",{platform:"windows",width:1100,height:850});
    expect(app.enabled("id:placeholder-browse-files-btn")).toBe(false);
    expect(app.enabled("id:preview-search")).toBe(true);
    await app.press("id:"+source);
    await app.waitFor("id:preview-child-child");
    expect(app.texts()).toContain("ended");
    await app.press("id:placeholder-browse-files-btn");
    await app.waitFor("id:select-file-code.ts");
    await app.press("id:select-file-code.ts");
    await app.press("id:select-file");
    await app.waitUntil(()=>app.texts().includes((source==="local"?"local:local":"remote:west")+":/repo/code.ts"));
    expect(app.layout("id:reference-placeholder-pane")).toBeNull();
  }
});

test("chat link preview resolves line references but refuses foreign file hosts and unrelated schemes",()=>{
  expect(markdownTarget("src/demo.ts#L12","/repo")).toEqual({path:"/repo/src/demo.ts",line:12});
  expect(markdownTarget("file:///D:/repo/My%20Notes.md#L9","/repo")).toEqual({path:"D:/repo/My Notes.md",line:9});
  expect(markdownTarget("demo.ts","")).toBeUndefined();
  expect(markdownTarget("../demo.ts","/repo/src")?.path).toBe("/repo/demo.ts");
  expect(markdownTarget("file:///notes.md","")?.path).toBe("/notes.md");
  for (const href of ["file://other/share/code.ts","//host/path.ts","custom:open.ts","../../bad.ts","~/bad.ts","file:///etc/passwd"]) {
    expect(markdownTarget(href,"/repo")).toBeUndefined();
  }
});

test("chat link preview opens approved local links at the requested line only",()=>{
  const {store}=connectedStore();
  store.openLinkInReference("file://remote/share/wrong.ts");
  store.openLinkInReference("file:///docs/actual.ts#L42");
  const files=store.referenceState().tabs.filter(t=>t.kind==="file");
  expect(files.map(t=>[t.path,t.targetLine])).toEqual([["/docs/actual.ts",42]]);
});

test("reply file link shares home requests only within one machine and context and rejects scoped or mismatched replies",async()=>{
  let calls=0;
  const lookup=machineHomes(async()=>{
    calls++;
    return JSON.stringify({type:"fs.roots.result",requestId:"r",machineId:"west",roots:[],separator:"/",
      scoped:calls===2,home:"/users/west"});
  });
  const a=lookup("relay","a","west");
  expect(await lookup("relay","a","west")).toBe(await a);
  expect(calls).toBe(1);
  expect(await lookup("relay","b","west")).toBeUndefined();
  expect(await lookup("relay","a","east")).toBeUndefined();
  expect(await lookup("local","a","west")).toBe("/users/west");
  expect(calls).toBe(4);
});

test("ignored files share one pending read per checkout and never cross machines or accounts",async()=>{
  const calls:string[]=[];
  const lookup=ignoredPaths(async(origin,machine,root)=>{
    calls.push(origin+":"+machine);
    return JSON.stringify({root:machine==="wrong"?"/different":root,available:true,
      files:[{status:"ignored",path:"out/"+machine}]});
  });
  const paths=(machine:string,account="one")=>lookup("relay",account,machine,"/repo");
  expect(paths("a")).toEqual([]);
  expect(paths("a")).toEqual([]);
  expect(paths("b")).toEqual([]);
  paths("wrong");
  await new Promise<void>(resolve=>setTimeout(resolve,0));
  expect(paths("a")).toEqual(["out/a"]);
  expect(paths("b")).toEqual(["out/b"]);
  expect(paths("wrong")).toEqual([]);
  expect(paths("a","two")).toEqual([]);
  expect(calls).toEqual(["relay:a","relay:b","relay:wrong","relay:a"]);
});

test("reply file link limits concurrent probes and discards abandoned requests",async()=>{
  const calls:string[]=[];
  const files=fileChecks((_origin,_machine,path)=>{calls.push(path);return path;});
  let active=true;
  const results=Array.from({length:20},(_,i)=>files.check("local","me","m","/"+i,()=>active));
  expect(calls.length).toBeLessThan(20);
  active=false;
  const sent=calls.slice();
  for(const path of sent) files.receive("local",{type:"fs.stat.result",requestId:path,machineId:"m",path,stat:{size:1,isDir:false}});
  expect(calls).toEqual(sent);
  expect((await Promise.all(results)).filter(Boolean).length).toBe(sent.length);
});

test("reply file link opens on the verified machine and keeps the remote toolbar available on hover",async()=>{
  const app=await open("./LinkPreview.fixture.tsx",{platform:"windows",width:720,height:640});
  await app.wait(150);
  const link="id:reply-file-src/confirmed.ts:42";
  expect(app.layout("id:reply-file-src/missing.ts")).toBeNull();
  await app.hover(link);
  await app.wait(250);
  expect(app.enabled("id:file-reveal-src/confirmed.ts:42")).toBe(false);
  await app.hover("id:file-copy-src/confirmed.ts:42");
  await app.wait(250);
  await app.press("id:file-copy-src/confirmed.ts:42");
  await app.waitUntil(()=>app.clipboard()==="/repo/src/confirmed.ts");
  await app.press("id:file-kax-src/confirmed.ts:42");
  expect(app.texts()).toContain("relay:m:/repo/src/confirmed.ts:42");
});

test("reply file link resolves on its own host and waits for the owner to register before retrying",async()=>{
  const app=await open("./LinkPreview.fixture.tsx",{platform:"windows",width:720,height:740});
  await app.wait(150);
  await app.press("id:reply-file-demo.ts");
  await app.waitFor("id:register-file-demo.ts");
  expect(app.texts()).not.toContain("registered:m:/home/ada/other");
  await app.press("id:register-file-demo.ts");
  await app.waitUntil(()=>app.texts().includes("retried:m:/home/ada/other/demo.ts"));
  expect(app.texts()).toContain("registered:m:/home/ada/other");
  expect(app.texts().filter(t=>t==="relay:m:/home/ada/other/demo.ts:17").length).toBe(2);
});

test("reply file link does not offer a guest registration after a denied read",async()=>{
  const app=await open("./LinkPreview.fixture.tsx",{platform:"windows",width:720,height:740});
  await app.press("id:guest");
  await app.wait(150);
  await app.press("id:reply-file-demo.ts");
  await app.waitUntil(()=>app.texts().includes("path is not inside any root granted to this caller"));
  expect(app.layout("id:register-file-demo.ts")).toBeNull();
});

test("chat link preview reveals a misleading file label but preserves an honest filename",async()=>{
  const app=await open("./LinkPreview.fixture.tsx",{platform:"windows",width:720,height:600});
  expect(app.texts().some(t=>t.includes("(docs/actual.ts#L42)"))).toBe(true);
  expect(app.texts().some(t=>t.includes("(src/demo.ts)"))).toBe(false);
});

test("chat link preview waits for hover and sends only the canonical target to its own machine",async()=>{
  const app=await open("./LinkPreview.fixture.tsx",{platform:"windows",width:720,height:600});
  const url="https://github.com/team/project/pull/42";
  expect(app.texts().some(t=>t.includes("(github.com)"))).toBe(true);
  expect(app.texts()).not.toContain(url);
  await app.press("id:load");
  await app.hover("id:preview-link-team/project#42");
  await app.waitUntil(()=>app.texts().includes("Restore sidebar previews"));
  expect(app.texts()).toContain(url);
  expect(app.texts()).toContain("Merged");
  await app.press("id:preview-link-team/project#42");
  expect(app.texts()).toContain("open:"+url+"?tab=x#details");
});

test("workspace rail never retries an unknown code as a machine key during a server outage",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1100,height:930});
  await app.press("id:rail-fleet-btn");
  await app.press("id:admission-tab-join");
  await app.type("id:admission-code","offline");
  await app.press("id:admission-join");
  await app.waitFor("id:admission-error");
  expect(app.texts()).toContain("Server unavailable (HTTP 503)");
  expect(app.layout("id:key-consent")).toBeNull();
});

test("workspace rail falls back to machine enrollment when an unfamiliar code is refused",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1100,height:930});
  await app.press("id:rail-fleet-btn");
  await app.press("id:admission-tab-join");
  await app.type("id:admission-code","future-key");
  await app.press("id:admission-join");
  await app.waitFor("id:key-consent");
  await app.press("id:key-consent");
  await app.press("id:admission-join");
  await app.waitUntil(()=>app.texts().includes("machine added"));
});

test("workspace rail accepts a machine key only after consent and clears consent on edit",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1100,height:930});
  await app.press("id:rail-fleet-btn");
  await app.press("id:admission-tab-join");
  await app.type("id:admission-code","kax://join?key=sample");
  await app.press("id:admission-join");
  await app.waitFor("id:key-consent");
  expect(app.enabled("id:admission-join")).toBe(false);
  await app.press("id:key-consent");
  await app.type("id:admission-code","2");
  expect(app.layout("id:key-consent")).toBeNull();
  await app.press("id:admission-join");
  await app.waitFor("id:key-consent");
  await app.press("id:key-consent");
  await app.press("id:admission-join");
  await app.waitUntil(()=>app.texts().includes("machine added"));
  expect(app.texts().some(t=>t.includes("consume:"))).toBe(false);
});

test("workspace rail validates relay links and keeps machine keys off the invite endpoint",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1100,height:930});
  for (const link of ["kax://join?code=SAFE&relay=https://wrong.invalid","kax://join?key=test-key","a".repeat(43)]) {
    await app.press("id:rail-fleet-btn");
    await app.press("id:admission-tab-join");
    await app.type("id:admission-code",link);
    await app.press("id:admission-join");
    expect(app.layout("id:admission-error")).not.toBeNull();
    expect(app.texts().some(t=>t.includes("consume:"))).toBe(false);
    await app.press("id:admission-close");
  }
  await app.press("id:rail-fleet-btn");
  await app.press("id:admission-tab-join");
  await app.type("id:admission-code","kax://join?code=sample%2Bcode&relay=https%3A%2F%2Fworkspace.invalid");
  await app.press("id:admission-join");
  await app.waitUntil(()=>app.texts().includes("consume:sample+code"));
});

test("workspace rail shows only joinable workspaces and lets members decide invitations",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1100,height:930});
  await app.press("id:rail-fleet-btn");
  await app.press("id:admission-tab-join");
  await app.waitFor("id:request-new");
  expect(app.texts().includes("Already joined")).toBe(false);
  await app.press("id:request-new");
  await app.waitUntil(()=>app.texts().includes("Requested"));
  expect(app.enabled("id:request-new")).toBe(false);
  await app.press("id:decline-offer");
  await app.waitUntil(()=>!app.layout("id:accept-offer"));
  expect(app.texts()).toContain("request:new|decline:offer");
});

test("workspace invite keeps old and newly issued links when listing finishes last", async () => {
  let finish!: (s:string)=>void;
  const old = {id:"old",workspaceId:"studio",code:"one",role:"member",revokedAt:null};
  const delayed = new Promise<string>(resolve=>{finish=resolve;});
  const manager = workspaceInvites({
    relayUrl:"https://test.invalid",relayUserId:"me",
    workspaceInvite:async(_,raw)=>{
      const {kind} = JSON.parse(raw);
      if (kind==="links") return delayed;
      if (kind==="reusable") return JSON.stringify({...old,id:"new",code:"two"});
      if (kind==="pending") throw new Error("not available (HTTP 404)");
      return "[]";
    },
  },"studio",()=>true);
  manager.load();
  await manager.write({kind:"reusable",role:"member",days:2,uses:1});
  await manager.write({kind:"revoke",link:"new"});
  finish(JSON.stringify([old]));
  await delayed;
  await Promise.resolve();
  expect(manager.links().map(l=>l.id)).toEqual(["new","old"]);
  expect(!!manager.links()[0].revokedAt).toBe(true);
  expect(manager.loadError()).toBe("");
  manager.close();
  expect(manager.links()).toEqual([]);
});

test("invite copy only confirms the newest completed write",async()=>{
  const app=await open("./CopyField.fixture.tsx",{platform:"windows",width:650,height:480});
  await app.press("id:invite-copy");
  await app.press("id:invite-copy");
  await app.press("id:request");
  await app.press("id:complete-copy");
  await app.wait(20);
  expect(app.texts()).toContain("copy requested");
  expect(app.texts().includes("copied")).toBe(false);
  await app.press("id:invite-copy");
  await app.press("id:failed");
  await app.waitUntil(()=>app.texts().includes("copy failed"));
  await app.press("id:disable");
  await app.press("id:invite-copy");
  expect(app.texts()).toContain("copy unavailable");
});

test("invite copy feedback follows the issued code across replacement, refusal and delayed writes",async()=>{
  const app=await open("./CopyField.fixture.tsx",{platform:"windows",width:650,height:480});
  await app.press("id:invite-copy");
  await app.press("id:replace-code");
  await app.press("id:complete-copy");
  await app.wait(20);
  expect(app.texts().includes("copied")).toBe(false);
  await app.press("id:invite-copy");
  await app.press("id:fail-copy");
  await app.waitUntil(()=>app.texts().includes("copy failed"));
  await app.press("id:invite-copy");
  await app.press("id:complete-copy");
  await app.waitUntil(()=>app.texts().includes("copied"));
  expect(app.texts()).toContain("Copied value: code 2");
  expect(app.texts().includes("copy failed")).toBe(false);
  await app.press("id:replace-code");
  expect(app.texts().includes("copied")).toBe(false);
});

test("workspace invite generates scoped links, handles invitations and clears codes on revocation", async () => {
  const app = await open("./Workspace.fixture.tsx",{platform:"windows",width:1000,height:1320});
  await app.press("id:workspace-nav-invite");
  await app.press("id:single-role");
  await app.press("id:single-viewer");
  await app.press("id:invite-create");
  expect(app.texts()).toContain("single:viewer:");
  expect(app.texts()).toContain("kax://join?code=sample%2Bcode&relay=https%3A%2F%2Fworkspace.invalid");
  expect(app.texts()).toContain("https://workspace.invalid/join?code=sample%2Bcode");
  await app.press("id:invite-link-create");
  expect(app.texts()).toContain("reusable:member:7");
  expect(app.texts()).toContain("https://workspace.invalid/join?code=multi");
  await app.press("id:invite-revoke-link");
  expect(app.texts().includes("https://workspace.invalid/join?code=multi")).toBe(false);
  await app.type("id:invite-email","test@example.invalid");
  await app.press("id:invite-send");
  expect(app.texts()).toContain("Ellis");
  expect(app.texts()).toContain("Invited Ellis as member.");
  expect(app.texts()).toContain("Approve (viewer)");
  await app.press("id:approve-dee");
  expect(app.texts()).toContain("approve::dee");
  expect(app.texts().includes("Join studio")).toBe(false);
  await app.press("id:revoke");
  expect(app.texts().includes("sample+code")).toBe(false);
  expect(app.texts().includes("Invited Ellis as member.")).toBe(false);
  expect(app.layout("id:invite-send")).toBeNull();
  expect(app.enabled("id:invite-create")).toBe(false);
  await app.hover("id:invite-create");
  await app.waitUntil(()=>app.texts().includes("Only the workspace owner and admins can invite people."),{timeout:1200});
});

test("workspace members ignore stale rosters and refuse owner and revoked writes", async () => {
  const current = {workspaceId:"team",role:"admin" as const,name:"Team",projects:[]};
  let viewer = false;
  const member = {userId:"owner",displayName:"One",role:"owner",createdAt:"2026-01-01"};
  let resolve!: (s:string)=>void;
  let requests = 0;
  let changes = 0;
  let directories = 0;
  const roster = memberRoster({
    relayUrl:"https://test.invalid",relayUserId:"me",
    workspaceMembers:async()=>++requests===1 ? new Promise<string>(done=>{resolve=done;}) :
      JSON.stringify([member,{...member,userId:"two",role:"member"}]),
    machinePermissions:async()=>"null",
    relayDirectory:async()=>{directories++;return "[]";},
    changeWorkspaceMember:async()=>{changes++;return "";},
  },()=>viewer ? {...current,role:"viewer"} : current,()=>[],async()=>{});
  const stale = roster.load();
  await roster.load();
  resolve("[]");
  await stale;
  expect(roster.rows()?.length).toBe(2);
  await roster.change("owner",null);
  viewer=true;
  await roster.change("two","admin");
  await roster.load();
  expect(changes).toBe(0);
  expect(directories).toBe(2);
  roster.close();
});

test("workspace members distinguish missing permission reports and refresh after role changes, removal and additions", async () => {
  const app = await open("./Workspace.fixture.tsx",{platform:"windows",width:1000,height:900});
  await app.press("id:workspace-nav-members");
  expect(app.texts()).toContain("Bao");
  expect(app.texts().some(s=>s.includes("Desktop (read)"))).toBe(true);
  expect(app.texts().some(s=>s.includes("1 machine you don't own"))).toBe(true);
  expect(app.texts().some(s=>s.includes("1 machine couldn't be read"))).toBe(true);
  await app.press("id:bao-online");
  await app.press("id:directory-profile-Bao");
  expect(app.texts()).toContain("Bao Online");
  expect(app.texts()).toContain("Observer");
  expect(app.texts()).toContain("relay-verified");
  expect(app.layout("id:viewer-access")).toBeNull();
  await app.keyboard.press("escape");
  expect(app.layout("id:viewer-profile")).toBeNull();
  await app.press("id:member-role-Bao");
  await app.press("id:member-role-Bao-assign-viewer");
  expect(app.texts()).toContain("studio:Bao:viewer:existing");
  await app.press("id:remove-member-Bao");
  expect(app.texts()).toContain("studio:Bao:remove:existing");
  expect(app.texts().includes("Bao")).toBe(false);
  await app.press("id:add-member-who");
  await app.press("id:member-choice-Cam");
  await app.press("id:workspace-add-member");
  expect(app.texts()).toContain("studio:Cam:member:add");
  expect(app.texts()).toContain("Cam");
  await app.press("id:revoke");
  expect(app.texts()).toContain("Only the workspace owner and admins can change roles or remove people.");
  expect(app.texts().includes("Add someone already on this server")).toBe(false);
});

test("workspace general rejects later public visibility after a private report and scopes pins by relay", async () => {
  const workspace = {workspaceId:"pinned",name:"Team",role:"admin" as const,projects:[]};
  const pins = new Map<string,string>();
  const storage = {
    getItem:async (key:string)=>pins.get(key) ?? null,
    setItem:async (key:string,value:string)=>{pins.set(key,value);},
  };
  await resolveWorkspaceTrust("HTTPS://One.invalid:443///", {...workspace,trustMode:"private"},storage);
  expect(pins.size).toBe(1);
  const pinned = await resolveWorkspaceTrust("https://one.invalid",{...workspace,trustMode:"trusted"},storage);
  expect(discoveryLocked(pinned)).toBe(true);
  expect(discoveryLocked(await resolveWorkspaceTrust("https://two.invalid",workspace,storage))).toBe(false);
  const failed = await resolveWorkspaceTrust("https://two.invalid",workspace,
    {...storage,getItem:async()=>{throw new Error("Storage unavailable");}});
  expect(discoveryLocked(failed)).toBe(true);
});

test("workspace general blocks writes after role revocation and discards stale success after reconnect", async () => {
  let resolve!: (s:string)=>void;
  let requests=0;
  const workspace = {workspaceId:"north",name:"Team",role:"admin" as const,projects:[]};
  const shared = sharedProjectStore({
    relayUserId:"me",relayUrl:"https://test.invalid",
    updateWorkspace:async()=>{requests++;return new Promise<string>(done=>{resolve=done;});},
  } as unknown as RelayFleetClient,()=>[]);
  shared.selected.set("north");
  shared.workspaces.set([workspace]);
  const editor = shared.workspaceEditor("north");
  const result = editor.update({name:"New"}).catch(err=>String(err));
  shared.clear();
  shared.selected.set("north");
  shared.workspaces.set([{...workspace,role:"viewer"}]);
  resolve(JSON.stringify({...workspace,name:"New"}));
  expect(await result).toContain("no longer editable");
  expect(shared.workspaces()[0].name).toBe("Team");
  const next = shared.workspaceEditor("north");
  expect(await next.update({name:"New"}).catch(err=>String(err))).toContain("no longer editable");
  shared.workspaces.set([{...workspace,pinnedPrivate:true}]);
  expect(await next.update({visibility:"public",description:""}).catch(err=>String(err))).toContain("cannot be made public");
  shared.workspaces.set([{...workspace,visibility:"public",trustUnknown:true}]);
  expect(await next.update({visibility:"private",description:"test"}).catch(err=>String(err))).toContain("unavailable");
  expect(requests).toBe(1);
});

test("workspace general defaults to the active workspace and sends only the intended metadata", async () => {
  const app = await open("./Workspace.fixture.tsx",{platform:"windows",width:1000,height:900});
  expect(app.texts()).toContain("Your role");
  await app.type("id:workspace-name"," Star");
  await app.press("id:workspace-rename");
  expect(app.texts()).toContain('["studio","North Star",null,null]');
  expect(app.texts()).toContain("Renamed.");
  await app.press("id:workspace-public");
  await app.type("id:workspace-description","  Studio notes  ");
  await app.press("id:workspace-save-discovery");
  expect(app.texts()).toContain('["studio",null,"public","Studio notes"]');
  await app.press("id:private");
  expect(app.texts()).toContain("Private (end-to-end encrypted) workspaces cannot be made public.");
  await app.press("id:revoke");
  expect(app.texts()).toContain("You can watch sessions in this workspace but not drive them.");
  await app.press("id:switch");
  await app.type("id:workspace-name"," Star");
  await app.press("id:workspace-rename");
  expect(app.texts()).toContain('["second","South Star",null,null]');
});

test("history search drops a navigated choice when focus leaves the input",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input","pending");
  await app.waitFor("id:search-option-from");
  await app.keyboard.press("down");
  await app.keyboard.press("tab");
  expect(app.layout("id:search-option-from")).toBeNull();
  await app.keyboard.press("shift+tab");
  await app.waitFor("id:search-option-from");
  await app.keyboard.press("enter");
  expect(app.value("id:global-search-input")).toBe("pending");
  expect(app.texts()).toContain("search a,search b");
});

test("history search repeats the shortcut to reopen filters after dismissing them",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input","old");
  await app.keyboard.press("escape");
  expect(app.layout("id:search-option-machine")).toBeNull();
  await app.keyboard.press("mod+shift+f");
  await app.waitFor("id:search-option-machine");
  expect(app.value("id:global-search-input")).toBe("old");
});

test("history search explains unresolved filters on hover before sending a request",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input",'vendor:codex machine:missing from:me ');
  await app.keyboard.press("escape");
  await app.hover("id:search-chip-0");
  await app.waitUntil(()=>app.texts().includes("No machine matches missing."));
  await app.press("id:search-remove-0");
  expect(app.value("id:global-search-input")).toBe("vendor:codex from:me ");
  expect(app.texts().some(t=>t.startsWith("search a"))).toBe(false);
});

test("history search removes one filter without touching a quoted phrase or its duplicate",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input",'"from:me" from:me has:code from:me');
  await app.press("id:search-remove-0");
  expect(app.value("id:global-search-input")).toBe('"from:me" has:code from:me');
});

test("history search completes a filter and its value and handles Escape in layers",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input","fr");
  await app.press("id:search-option-from");
  await app.press("id:search-value-me");
  expect(app.value("id:global-search-input")?.trim()).toBe("from:me");
  await app.type("id:global-search-input"," test");
  await app.waitFor("id:search-option-machine");
  await app.keyboard.press("escape");
  expect(app.layout("id:search-option-machine")).toBeNull();
  expect(app.value("id:global-search-input")?.includes("test")).toBe(true);
  await app.keyboard.press("escape");
  expect(app.value("id:global-search-input")).toBe("");
  await app.keyboard.press("escape");
  expect(app.layout("id:global-search-input")).toBeNull();
});

test("history search accepts the navigated value without running a search",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input","sky from:");
  await app.waitFor("id:search-value-agent");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  expect(app.value("id:global-search-input")?.trim()).toBe("sky from:agent");
  expect(app.texts().some(t=>t.includes("search a"))).toBe(false);
});

test("history search binds hits to host and registered chat, rejects unknown scopes and cancels each scan",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input",'"blue sky" from:me');
  await app.press("id:search-submit");
  await app.waitUntil(()=>app.texts().includes("unopened b"));
  expect(app.texts()).toContain("unopened a");
  expect(app.texts()).toContain("2 of 2 machines answered.");
  expect(app.texts()).toContain("a stopped early, so there may be more history to search.");
  expect(app.texts()).toContain("5 conversations read.");
  expect(app.texts().includes("wrong source")).toBe(false);
  expect(app.texts().includes("unlisted text")).toBe(false);
  await app.press("id:search-sort-newest");
  await app.type("id:global-search-input"," machine:missing");
  await app.press("id:search-submit");
  expect(app.texts().join(" ")).toContain("No machine matches missing.");
  expect(app.layout("id:search-coverage")).toBeNull();
  expect(app.texts().includes("unopened b")).toBe(false);
  expect(app.texts()).toContain("search a,search b");
});

test("history search narrows by canonical chat ID even for duplicate display names",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input",'"blue sky" from:me');
  await app.press("id:search-submit");
  await app.waitUntil(()=>app.texts().includes("unopened b"));
  await app.press("id:narrow-in-b-chat");
  expect(app.value("id:global-search-input")).toBe('"blue sky" from:me in:b-chat');
  await app.waitUntil(()=>app.texts().includes("search a,search b,search b") && app.texts().some(t=>t.toLowerCase()==="1 result"));
  expect(app.texts()).toContain("unopened b");
  expect(app.texts().includes("unopened a")).toBe(false);
  expect(app.texts()).toContain("search a,search b,search b");
});

test("history search refuses a misspelled status instead of searching every chat",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input","status:typo");
  await app.press("id:search-submit");
  expect(app.texts()).toContain("Unknown or incomplete filter: status:typo");
  expect(app.texts().some(s=>s.startsWith("search a"))).toBe(false);
});

test("history search arrow keys cross result groups and Enter opens the focused chat",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input",'"blue sky" from:me');
  await app.keyboard.press("enter");
  await app.waitUntil(()=>app.texts().includes("unopened b"));
  await app.keyboard.press("down");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("Selected b-chat");
});

test("history search shows syntax, repeats a recent query after zero matches, then clears it",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  expect(app.texts()).toContain("machine:name - only that machine");
  await app.type("id:global-search-input","machine:a absent");
  await app.press("id:search-submit");
  await app.waitUntil(()=>app.texts().includes("Nothing matched machine:a absent."));
  expect(app.texts()).toContain("1 of 1 machines answered.");
  expect(app.texts()).toContain("1 conversations read.");
  await app.press("id:recent-query-0");
  await app.waitUntil(()=>app.texts().includes("search a,search a"));
  await app.press("id:recent-clear");
  expect(app.layout("id:recent-query-0")).toBeNull();
  expect(app.texts()).toContain("Nothing matched machine:a absent.");
});

test("history search reports disjoint filters and offline conversations without a wider request",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input","machine:a in:b-chat");
  await app.press("id:search-submit");
  expect(app.texts()).toContain("Nothing matched machine:a in:b-chat.");
  await app.press("id:search-clear");
  await app.type("id:global-search-input","in:c-chat");
  await app.press("id:search-submit");
  expect(app.texts()).toContain("No answer from c.");
  expect(app.texts().some(t=>t.startsWith("search "))).toBe(false);
});

test("history search failed replies cannot double-count discarded partial results",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input","machine:a failed");
  await app.press("id:search-submit");
  await app.waitUntil(()=>app.texts().includes("No answer from a."));
  expect(app.texts().some(t=>t.includes("stopped early"))).toBe(false);
  expect(app.texts()).toContain("a: unavailable");
});

test("history search keeps finished results on Stop and clears coverage with the query",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input",'"blue sky" from:me has:code');
  await app.press("id:search-submit");
  await app.waitUntil(()=>app.texts().includes("unopened a"));
  expect(app.texts()).toContain("1 of 2 machines answered.");
  await app.press("id:search-submit");
  expect(app.texts()).toContain("search a,search b,cancel b");
  expect(app.texts()).toContain("No answer from b.");
  expect(app.texts()).toContain("unopened a");
  await app.press("id:search-clear");
  expect(app.layout("id:search-coverage")).toBeNull();
  expect(app.texts().includes("unopened a")).toBe(false);
  await app.type("id:global-search-input","machine:c absent");
  await app.press("id:search-submit");
  expect(app.texts()).toContain("No answer from c.");
  expect(app.texts()).toContain("0 of 1 machines answered.");
  expect(app.texts()).toContain("search a,search b,cancel b");
});

test("history search quick filters leave quoted text and spacing intact",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  const phrase='"find  vendor:codex in this"';
  await app.type("id:global-search-input",phrase);
  await app.keyboard.press("escape");
  await app.press("id:search-facet-vendor:codex");
  expect(app.value("id:global-search-input")).toBe(phrase+" vendor:codex");
  await app.press("id:search-facet-vendor:codex");
  expect(app.value("id:global-search-input")).toBe(phrase);
});

test("history search Stop cancels the active requests without showing zero matches",async()=>{
  const app=await open("./Search.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.type("id:global-search-input","pending");
  await app.press("id:search-submit");
  await app.press("id:search-submit");
  expect(app.texts()).toContain("search a,search b,cancel a,cancel b");
  expect(app.texts()).toContain("Search stopped.");
  expect(app.texts()).toContain("0 of 2 machines answered.");
  expect(app.texts()).toContain("No answer from a, b.");
  expect(app.texts().includes("No matching conversations")).toBe(false);
});

test("workspace dialogs preserve the unsaved new project and close on Escape",async()=>{
  const app=await open("./DialogDraft.fixture.tsx",{platform:"windows",width:1120,height:800});
  await app.press("id:add-project-btn");
  await app.type("id:new-project-name","Blue Sky");
  await app.type("id:project-path","C:/Blue");
  await app.press("id:stage-folder");
  await app.press("id:sidebar-search-page-btn");
  await app.waitFor("id:search-option-from");
  await app.type("id:global-search-input","search");
  await app.press("id:workspace-dialog-close");
  await app.press("id:sidebar-search-page-btn");
  await app.waitFor("id:search-option-from");
  expect(app.value("id:global-search-input")).toBe("");
  await app.type("id:global-search-input","search");
  await app.keyboard.press("escape");
  expect(app.value("id:global-search-input")).toBe("search");
  await app.keyboard.press("escape");
  expect(app.value("id:global-search-input")).toBe("");
  await app.keyboard.press("escape");
  expect(app.value("id:new-project-name")).toBe("Blue Sky");
  expect(app.layout("id:global-search-input")).toBeNull();
  expect(app.layout("id:unstage-0")!.hidden).toBe(false);
  for (const item of ["plugins","workspace-settings"]) {
    await app.press("id:machine-switcher-btn");
    await app.press("id:switcher-"+item+"-item");
    expect(app.layout("id:workspace-dialog-close")!.hidden).toBe(false);
    await app.keyboard.press("escape");
    expect(app.layout("id:workspace-dialog-close")).toBeNull();
    expect(app.value("id:new-project-name")).toBe("Blue Sky");
    expect(app.layout("id:unstage-0")!.hidden).toBe(false);
  }
});

test("shared Start offers role-aware creation and empty search without local machine actions", async () => {
  const app = await open("./Projects.fixture.tsx",{platform:"windows",width:1000,height:920});
  await app.press("id:start");
  expect(app.texts()).toContain("Open a chat from the sidebar, or start something new here.");
  expect(app.layout("id:home-auto-register-switch")).toBeNull();
  expect(app.layout("id:workspace-page-close-btn")).toBeNull();
  await app.press("id:start-create-project");
  expect(app.layout("id:new-project-name")!.hidden).toBe(false);
  await app.press("id:workspace-page-close-btn");
  await app.press("id:viewer");
  expect(app.layout("id:start-create-project")).toBeNull();
  expect(app.texts()).toContain("Your role in this workspace can't create projects.");
  await app.press("id:start-search");
  expect(app.value("id:global-search-input")).toBe("");
  expect(app.texts().includes("No matching conversations")).toBe(false);
  expect(app.texts().some(t=>t.includes("matching sessions"))).toBe(false);
  await app.type("id:global-search-input","app");
  expect(app.texts().some(t=>t.toLowerCase()==="2 matching sessions")).toBe(true);
  await app.press("id:workspace-dialog-close");
  expect(app.layout("id:start-search")!.hidden).toBe(false);
  await app.press("id:start-search");
  await app.type("id:global-search-input","app");
  await app.keyboard.press("escape");
  await app.press("id:search-hit-b");
  expect(app.layout("id:global-search-input")).toBeNull();
  expect(app.layout("id:start-search")).toBeNull();
  expect(app.texts()).toContain("Selected: b");
});

test("a peer rename updates an untouched project name but preserves an edit in progress", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:1000,height:900,clock:{}});
  await app.press("id:existing-projects");
  await app.press("id:peer-rename");
  await app.press("id:edit-p");
  await app.wait(1050);
  expect(app.value("id:project-name")).toBe("New East");
  expect(app.enabled("id:project-rename")).toBe(false);
  await app.type("id:project-name"," West");
  await app.wait(1000);
  expect(app.value("id:project-name")).toBe("New East West");
  await app.press("id:project-rename");
  await app.wait(50);
  expect(app.texts()).toContain("Renamed.");
  await app.wait(1000);
  expect(app.value("id:project-name")).toBe("New East West East");
  expect(app.enabled("id:project-rename")).toBe(false);
  expect(app.texts().includes("Renamed.")).toBe(false);
});

test("shared settings revoke controls offline and reload the owner on reconnect",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1000,height:900,clock:{}});
  await app.press("id:shared");
  await app.type("id:new-project-name","Studio");
  await app.press("id:projects-submit");
  await app.wait(50);
  await app.press("id:failed-refresh");
  await app.press("id:outage");
  await app.press("id:edit-p");
  await app.press("id:project-nav-General");
  await app.wait(50);
  expect(app.enabled("id:project-transfer")).toBe(true);
  await app.press("id:project-delete");
  expect(app.layout("id:confirm-project-change")).not.toBeNull();
  await app.wait(850);
  expect(app.layout("id:confirm-project-change")).toBeNull();
  expect(app.texts()).toContain("Unavailable while the relay network is disconnected");
  expect(app.layout("id:project-transfer")).toBeNull();
  expect(app.enabled("id:project-delete")).toBe(false);
  await app.wait(1600);
  expect(app.texts()).toContain("Error: Could not refresh members");
  expect(app.enabled("id:project-delete")).toBe(false);
  await app.press("id:retry-project-access");
  await app.wait(50);
  expect(app.texts()).toContain("Taylor");
  expect(app.layout("id:project-transfer")).toBeNull();
});

test("shared settings close open role menus and retry the relay from Permissions",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1000,height:900,clock:{}});
  await app.press("id:shared");
  await app.type("id:new-project-name","Studio");
  await app.press("id:projects-submit");
  await app.wait(50);
  await app.press("id:outage");
  await app.press("id:edit-p");
  await app.press("id:project-nav-Permissions");
  await app.wait(50);
  await app.press("id:project-role-other");
  expect(app.layout("id:role-viewer")).not.toBeNull();
  await app.wait(850);
  expect(app.layout("id:role-viewer")).toBeNull();
  await app.press("id:retry-project-relay");
  expect(app.enabled("id:retry-project-relay")).toBe(false);
  await app.wait(300);
  expect(app.texts()).toContain("Taylor");
  expect(app.layout("id:project-role-other")).toBeNull();
  expect(app.layout("id:role-viewer")).toBeNull();
});

test("shared settings dismiss a selected transfer recipient when the relay disconnects", async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1000,height:900,clock:{}});
  await app.press("id:shared");
  await app.type("id:new-project-name","Studio");
  await app.press("id:projects-submit");
  await app.wait(50);
  await app.press("id:outage");
  await app.press("id:edit-p");
  await app.press("id:project-nav-General");
  await app.wait(50);
  await app.press("id:project-transfer");
  await app.press("id:new-owner");
  await app.press("id:recipient-other");
  expect(app.enabled("id:confirm-transfer")).toBe(true);
  await app.wait(900);
  expect(app.layout("id:confirm-transfer")).toBeNull();
  await app.wait(1600);
  expect(app.texts()).toContain("Taylor");
  expect(app.layout("id:confirm-transfer")).toBeNull();
});

test("shared settings rename, change and inherit roles, then transfer to a non-owner", async () => {
  const app = await open("./Projects.fixture.tsx", { platform: "windows", width: 1000, height: 900 });
  await app.press("id:shared");
  await app.type("id:new-project-name", "Studio");
  await app.press("id:projects-submit");
  await app.wait(50);
  await app.press("id:edit-p");
  await app.press("id:project-nav-General");
  await app.type("id:project-name", " West");
  await app.press("id:project-rename");
  await app.wait(50);
  expect(app.texts()).toContain("Renamed.");
  await app.press("id:project-nav-Permissions");
  await app.press("id:project-role-other");
  await app.press("id:role-viewer");
  await app.wait(50);
  expect(app.texts()).toContain("viewer");
  await app.press("id:project-role-other");
  await app.press("id:role-inherit");
  await app.wait(50);
  expect(app.texts()).toContain("Workspace role (member)");
  await app.press("id:project-nav-General");
  await app.press("id:project-transfer");
  await app.press("id:new-owner");
  await app.press("id:recipient-other");
  await app.press("id:confirm-transfer");
  await app.wait(50);
  expect(app.texts()).toContain("Taylor");
  expect(app.texts().includes("Transfer ownership")).toBe(false);
});

test("shared delete only runs on confirmation and leaves machine registrations alone", async () => {
  const app = await open("./Projects.fixture.tsx", { platform: "windows", width: 1000, height: 900 });
  await app.press("id:shared");
  await app.type("id:new-project-name", "Studio");
  await app.press("id:projects-submit");
  await app.wait(50);
  await app.press("id:edit-p");
  await app.press("id:project-nav-General");
  await app.press("id:project-delete");
  expect(app.texts()).toContain("1 projects");
  await app.press("id:confirm-project-change");
  await app.wait(50);
  expect(app.texts()).toContain("No projects in this workspace yet.");
  expect(app.texts()).toContain("create:Studio,delete:p");
});

test("a shared project created without folders accepts a checkout from Edit", async () => {
  const app = await open("./Projects.fixture.tsx", { platform: "windows", width: 1000, height: 900 });
  await app.press("id:shared");
  await app.type("id:new-project-name", "Night Shift");
  await app.press("id:projects-submit");
  await app.wait(50);
  await app.press("id:edit-p");
  await app.press("id:project-nav-Folders");
  await app.type("id:project-path", "/app");
  await app.press("id:stage-folder");
  await app.wait(50);
  expect(app.texts()).toContain("On Alpha");
  expect(app.texts()).toContain("/app");
});

test("reopening New project cannot continue an abandoned folder preview", async () => {
  const app = await open("./Projects.fixture.tsx",{platform:"windows",width:1000,height:920});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.type("id:project-path","C:/Delayed");
  await app.press("id:projects-submit");
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.type("id:new-project-name","New draft");
  await app.press("id:complete");
  await app.wait(50);
  expect(app.texts().includes("registered:Delayed")).toBe(false);
  expect(app.value("id:new-project-name")).toBe("New draft");
});

test("machine access distinguishes first check, failed or omitted hosts and explicit refusals",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:1020});
  await app.press("id:shared");
  expect(app.enabled("id:project-browse")).toBe(true);
  await app.press("id:check-access");
  expect(app.texts()).toContain("Checking what you may do on this machine…");
  expect(app.enabled("id:project-browse")).toBe(false);
  expect(app.texts().includes("Check again")).toBe(false);
  for (let i=0;i<2;i++) {
    await app.press("id:complete");
    await app.waitUntil(()=>app.texts().includes("Check again") && app.enabled("id:retry-access-a"));
    expect(app.texts().join(" ").includes("Internal relay failure")).toBe(false);
    await app.press("id:retry-access-a");
    expect(app.enabled("id:retry-access-a")).toBe(false);
  }
  await app.press("id:complete");
  await app.waitUntil(()=>app.texts().includes("You can watch here, but not type"));
  expect(app.enabled("id:project-browse")).toBe(false);
  await app.press("id:project-machine");
  await app.press("id:project-machine-b");
  expect(app.texts()).toContain("You have no access to this machine");
  expect(app.texts().includes("Check again")).toBe(false);
  expect(app.enabled("id:project-browse")).toBe(false);
});

test("machine access excludes stale hosts before the first verified workspace response",async()=>{
  const {store,relay}=connectedStore();
  store.shared.clear();
  store.shared.selected.set("studio");
  Object.assign(relay,{machineAccess:async()=>{throw Error("offline");}});
  const loading=store.shared.loadAccess();
  expect(store.sidebarHosts()).toEqual([]);
  await loading;
  expect(store.sidebarHosts()).toEqual([]);
  Object.assign(relay,{machineAccess:async()=>"[]"});
  await store.shared.loadAccess();
  expect(store.sidebarHosts()).toEqual([]);
  Object.assign(relay,{machineAccess:async()=>JSON.stringify([{machineId:"a",permission:"write"}])});
  await store.shared.loadAccess();
  expect(store.sidebarHosts().length).toBe(1);
});

test("machine access scopes projects without changing the direct machine roster",async()=>{
  const {store,relay}=connectedStore();
  const shared=store.shared;
  shared.selected.set("studio");
  const refresh=async(projectWorkspaceId?:string|null)=>{
    Object.assign(relay,{machineAccess:async()=>JSON.stringify([{machineId:"a",permission:"write",projectWorkspaceId}])});
    await shared.loadAccess();
  };
  await refresh();
  expect(shared.writableMachine("a","studio")).toBe(true);
  await refresh("other");
  expect(shared.writableMachine("a","studio")).toBe(false);
  expect(shared.writableMachine("a","other")).toBe(true);
  expect(store.sidebarHosts()).toEqual([]);
  await refresh(null);
  expect(shared.writableMachine("a","other")).toBe(false);
  expect(shared.writableMachine("a")).toBe(true);
  expect(store.remoteMachines().length).toBe(1);
  Object.assign(relay,{machineAccess:async()=>{throw Error("unavailable");}});
  await shared.loadAccess();
  expect(store.sidebarHosts()).toEqual([]);
  shared.clear(true);
  expect(store.sidebarHosts()).toEqual([]);
  await refresh("studio");
  expect(store.sidebarHosts().length).toBe(1);
  await refresh(null);
  shared.clear();
  await refresh();
  expect(shared.writableMachine("a","studio")).toBe(true);
});

test("machine access refresh ignores superseded requests and results from a disconnected account",async()=>{
  const {store,relay}=connectedStore();
  store.shared.clear();
  const pending:((value:string)=>void)[]=[];
  Object.assign(relay,{machineAccess:()=>new Promise<string>(resolve=>pending.push(resolve))});
  const first=store.shared.loadAccess();
  const next=store.shared.loadAccess();
  const write=JSON.stringify([{machineId:"a",permission:"write",projectWorkspaceId:null}]);
  pending[0](write);
  await first;
  expect(store.shared.checkingAccess()).toBe(true);
  expect(store.shared.machineAccess("a")).toBe("checking");
  store.shared.clear();
  pending[1](write);
  await next;
  expect(store.shared.checkingAccess()).toBe(false);
  expect(store.shared.writableMachine("a")).toBe(false);
  store.shared.selected.set("studio");
  expect(store.sidebarHosts().length).toBe(1);
});

test("local project creation reuses a registered child's root and confirms moving it elsewhere",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:1080});
  await app.press("id:manage");
  async function create(...paths:string[]) {
    await app.press("id:projects-create");
    for(const path of paths) {
      await app.type("id:project-path","C:/work/"+path);
      await app.press("id:stage-folder");
    }
    await app.press("id:projects-submit");
  }
  await create("Alpha","Beta");
  await app.waitFor("id:edit-Alpha");
  await create("Beta","Gamma");
  expect(app.texts()).toContain("Submitted: Alpha,Beta,Gamma");
  await app.press("id:edit-Alpha");
  await app.press("id:project-nav-Folders");
  expect(app.texts()).toContain("C:/work/Gamma");
  await app.keyboard.press("escape");
  await create("Delta","Beta","Epsilon");
  await app.waitFor("id:decline-move");
  expect(app.texts()).toContain("C:/work/Beta is already part of Alpha.");
  await app.press("id:decline-move");
  expect(app.texts()).toContain("Submitted: Alpha,Beta,Gamma,Delta");
  await app.press("id:projects-submit");
  await app.press("id:accept-move");
  await app.waitFor("id:edit-Delta");
  expect(app.texts()).toContain("Submitted: Alpha,Beta,Gamma,Delta,Beta,Epsilon");
  await app.press("id:edit-Delta");
  await app.press("id:project-nav-Folders");
  expect(app.texts()).toContain("C:/work/Beta");
  expect(app.texts()).toContain("C:/work/Epsilon");
});

test("local project creation protects existing names and detects ignored parent assignments",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:1080});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.press("id:folder-0");
  await app.press("id:projects-submit");
  await app.waitFor("id:edit-Alpha");
  await app.press("id:projects-create");
  await app.type("id:new-project-name","Other");
  await app.type("id:project-path","C:/work/Alpha");
  await app.press("id:stage-folder");
  await app.type("id:project-path","C:/work/Legacy");
  await app.press("id:projects-submit");
  expect(app.texts()).toContain("Could not add C:/work/Alpha: This folder belongs to Alpha. Clear the name to add folders to that project.");
  expect(app.texts()).toContain("Submitted: Alpha");
  await app.clear("id:new-project-name");
  await app.press("id:projects-submit");
  expect(app.texts()).toContain("Could not add C:/work/Legacy: The machine did not file this folder under the selected project. Refresh the project list and try again.");
  expect(app.texts()).toContain("Submitted: Alpha,Legacy");
});

test("local project can finish after removing its last failed folder",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:1020});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.press("id:folder-0");
  await app.type("id:project-path","C:/Rejected");
  await app.press("id:projects-submit");
  await app.waitUntil(()=>app.texts().includes("Could not add C:/Rejected: Access denied"));
  await app.press("id:unstage-1");
  expect(app.enabled("id:projects-submit")).toBe(true);
  await app.press("id:projects-submit");
  await app.waitFor("id:edit-Alpha");
});

test("staged checkout failure identifies the disconnected host and stops before later folders",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:1020});
  await app.press("id:shared");
  await app.type("id:new-project-name","Moon");
  await app.type("id:project-path","/workspace");
  await app.press("id:stage-folder");
  await app.press("id:project-machine");
  await app.press("id:project-machine-b");
  await app.press("id:disconnect-alpha");
  await app.type("id:project-path","/other");
  await app.press("id:projects-submit");
  await app.wait(50);
  expect(app.texts()).toContain("Could not add /workspace: Alpha is no longer connected. Pick another machine.");
  expect(app.texts()).toContain("create:Moon");
  await app.press("id:unstage-0");
  expect(app.texts().some(s=>s.includes("no longer connected"))).toBe(false);
  await app.press("id:projects-submit");
  await app.waitUntil(()=>app.texts().includes("create:Moon,b:/other"));
});

test("a folder draft cannot move to a different machine when its original host goes offline", async () => {
  const app = await open("./Projects.fixture.tsx", {platform:"windows",width:1100,height:900});
  await app.press("id:shared");
  await app.type("id:new-project-name","Studio");
  await app.type("id:project-path","/alpha-only");
  await app.press("id:disconnect-alpha");
  expect(app.enabled("id:projects-submit")).toBe(false);
  await app.press("id:project-machine");
  await app.press("id:project-machine-b");
  expect(app.value("id:project-path")).toBe("");
  await app.type("id:project-path","/beta-only");
  await app.press("id:projects-submit");
  await app.wait(50);
  expect(app.texts()).toContain("create:Studio,b:/beta-only");
});

test("a named workspace project keeps same-path checkouts on two machines through a partial retry", async () => {
  const app = await open("./Projects.fixture.tsx", { platform: "windows", width: 1000, height: 900 });
  await app.press("id:shared");
  await app.type("id:new-project-name", "Night Shift");
  await app.type("id:project-path", "/work/app");
  await app.press("id:stage-folder");
  await app.press("id:project-machine");
  await app.press("id:project-machine-b");
  await app.type("id:project-path", "/work/app");
  await app.press("id:projects-submit");
  await app.wait(50);
  expect(app.texts()).toContain("Could not add /work/app: Beta is busy");
  expect(app.texts().includes("Create with 2 folders")).toBe(false);
  await app.press("id:projects-submit");
  await app.wait(50);
  expect(app.texts()).toContain("Night Shift");
  expect(app.texts()).toContain("2 locations · 0 chats");
  expect(app.texts()).toContain("create:Night Shift,a:/work/app,b:/work/app,b:/work/app");
});

test("taking a folder out reports a failed second registration and offers a way back", async () => {
  const app = await open("./Projects.fixture.tsx", { platform:"windows", width:930, height:850 });
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.press("id:folder-0");
  await app.press("id:folder-1");
  await app.press("id:projects-submit");
  await app.wait(40);
  await app.press("id:fail-next");
  await app.press("id:edit-Alpha");
  await app.press("id:project-nav-Folders");
  await app.press("id:unfile-Beta");
  await app.press("id:confirm-project-change");
  await app.wait(40);
  expect(app.texts()).toContain("C:/work/Beta was removed from the project but could not be registered on this machine again: Folder unavailable. Add it again with Add folder.");
  expect(app.layout("id:unfile-Beta")).toBeNull();
  await app.type("id:project-path","C:/work/Beta");
  await app.press("id:stage-folder");
  await app.wait(40);
  expect(app.layout("id:unfile-Beta")).not.toBeNull();
});

test("detected folder picker filters by normalized parent, keeps adds open and distinguishes an exhausted list",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1000,height:900});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.press("id:folder-0");
  await app.press("id:projects-submit");
  await app.waitFor("id:edit-Alpha");
  await app.press("id:edit-Alpha");
  await app.press("id:project-nav-Folders");
  await app.press("id:choose-detected");
  await app.press("id:detected-group");
  await app.press("id:detected-group-parent");
  expect(app.texts()).toContain("C:/work");
  await app.type("id:detected-filter"," c:\\WORK\\b");
  expect(app.layout("id:add-to-project-C:/work/Beta")).not.toBeNull();
  await app.type("id:detected-filter","z");
  expect(app.texts()).toContain("Nothing detected matches “c:\\WORK\\bz”.");
  await app.keyboard.press("backspace");
  await app.press("id:add-to-project-C:/work/Beta");
  await app.waitUntil(()=>app.texts().includes("Every folder with a session in it is already registered."));
  await app.press("id:detected-done");
  expect(app.layout("id:project-nav-Folders")).not.toBeNull();
  expect(app.texts()).toContain("C:/work/Beta");
});

test("local filing rejects a new owner or a removed destination before the queued write",async()=>{
  const {store,local}=connectedStore();
  store.daemonInfo.set({machineId:"m"});
  const project=(id:string)=>({machineId:"m",projectId:id,name:id,path:"C:/"+id});
  const rows=[project("source"),project("other"),project("target")];
  const child={...project("docs"),parentProjectId:"source"};
  let writes=0;
  Object.assign(local,{addProject:()=>{writes++;throw Error("Unexpected filing");}});
  for (const replaced of [
    [...rows,{...child,parentProjectId:"other"}],
    [...rows.slice(0,2),child],
    [{...rows[0],parentProjectId:"unresolved"},...rows.slice(1),child],
  ]) {
    store.localProjects.set([...rows,child]);
    const filing=localFiling(store,"m","C:/docs","target",()=>true);
    expect(filing.moveFrom).toBe("source");
    const result=filing.submit("C:/docs");
    store.localProjects.set(replaced);
    expect(await result.then(()=>"ok",err=>String(err))).toContain("selection changed");
  }
  expect(writes).toBe(0);
});

test("project settings confirm before taking a registered folder from another multi-folder project",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1000,height:1040});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.press("id:folder-0");
  await app.press("id:folder-1");
  await app.press("id:projects-submit");
  await app.waitFor("id:edit-Alpha");
  await app.press("id:projects-create");
  await app.type("id:project-path","C:/work/Delta");
  await app.press("id:projects-submit");
  await app.waitFor("id:edit-Delta");
  await app.press("id:edit-Delta");
  await app.press("id:project-nav-Folders");
  await app.type("id:project-path","C:/work/Beta");
  await app.press("id:stage-folder");
  await app.waitFor("id:accept-move");
  expect(app.texts()).toContain("C:/work/Beta is already part of Alpha.");
  expect(app.texts()).toContain("Submitted: Alpha,Beta,Delta");
  await app.press("id:accept-move");
  await app.waitFor("text:Submitted: Alpha,Beta,Delta,Beta");
  expect(app.value("id:project-path")).toBe("");
});

test("project settings keep a refused parent assignment visible for correction",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1000,height:920});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.press("id:folder-0");
  await app.press("id:projects-submit");
  await app.waitFor("id:edit-Alpha");
  await app.press("id:edit-Alpha");
  await app.press("id:project-nav-Folders");
  await app.type("id:project-path","C:/work/Legacy");
  await app.press("id:stage-folder");
  expect(app.texts()).toContain("The machine did not file this folder under the selected project. Refresh the project list and try again.");
  expect(app.value("id:project-path")).toBe("C:/work/Legacy");
});

test("folder discovery offers counts without sessions; create files both folders under one project", async () => {
  const app = await open("./Projects.fixture.tsx", { platform: "windows", width: 930, height: 850 });
  await app.press("id:manage");
  await app.press("id:projects-create");
  expect(app.texts()).toContain("Beta");
  await app.press("id:folder-0");
  await app.press("id:folder-0");
  expect(app.enabled("id:projects-submit")).toBe(false);
  await app.press("id:folder-0");
  await app.press("id:folder-1");
  expect(app.texts()).toContain("names the project");
  expect(app.texts()).toContain("Create with 2 folders");
  await app.press("id:projects-submit");
  await app.wait(40);
  expect(app.texts()).toContain("Alpha");
  expect(app.texts()).toContain("2 locations · 0 chats");
  expect(app.texts()).not.toContain("Beta");
  await app.press("id:edit-Alpha");
  await app.press("id:project-nav-Folders");
  expect(app.texts()).toContain("C:/work/Alpha");
  expect(app.texts()).toContain("C:/work/Beta");
  await app.press("id:unfile-Beta");
  await app.press("id:confirm-project-change");
  await app.wait(40);
  await app.press("id:project-close");
  expect(app.texts()).toContain("2 projects");
  await app.press("id:edit-Alpha");
  await app.press("id:project-nav-Folders");
  await app.press("id:choose-detected");
  await app.press("id:add-to-project-C:/work/Beta");
  // After separating Beta it is a standalone folder, so Tauri files it directly.
  expect(app.layout("id:accept-move")).toBeNull();
  await app.wait(40);
  await app.press("id:detected-done");
  await app.waitFor("id:project-nav-Folders");
  await app.press("id:project-close");
  expect(app.texts()).toContain("2 locations · 0 chats");
});

test("project promotion carries the custom name when another client removes the root",()=>{
  const {store,local}=connectedStore();
  Object.assign(local,{refresh(){}});
  store.machineFilter.set("local");
  const root={machineId:"local",projectId:"root",path:"/root",name:"root"};
  const child={machineId:"local",projectId:"child",path:"/lib",name:"lib"};
  store.settings.update(s=>({...s,projectNames:{'["local","root"]':"My Project"}}));
  local.emit({type:"project.list.result",projects:[root,{...child,parentProjectId:"root"}]});
  local.emit({type:"project.lifecycle",change:"removed",project:root});
  local.emit({type:"project.lifecycle",change:"added",project:child});
  local.emit({type:"project.list.result",projects:[child,root]});
  expect(store.projects().map(p=>p.name)).toEqual(["My Project","root"]);
});

test("project promotion keeps existing names and never transfers them on a refile",()=>{
  const {store,local}=connectedStore();
  Object.assign(local,{refresh(){}});
  store.machineFilter.set("local");
  const child={machineId:"local",projectId:"child",path:"/lib",name:"lib"};
  const names={'["local","root"]':"My Project",'["local","other"]':"Other"};
  store.settings.update(s=>({...s,projectNames:names}));
  local.emit({type:"project.list.result",projects:[{...child,parentProjectId:"root"}]});
  local.emit({type:"project.lifecycle",change:"added",project:{...child,parentProjectId:"other"}});
  expect(store.settings().projectNames).toEqual(names);
  store.settings.update(s=>({...s,projectNames:{...names,'["local","child"]':"Library"}}));
  local.emit({type:"project.lifecycle",change:"added",project:child});
  expect(store.projects()[0]?.name).toBe("Library");
  expect(store.settings().projectNames['["local","other"]']).toBe("Other");
});

test("sidebar activity follows the language and uses a short date for older chats",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:970,height:820});
  expect(app.texts()).toContain("just now");
  await app.press("id:zh");
  expect(app.texts()).toContain("刚刚");
  const time=new Date(2026,8,18,12).getTime();
  const old=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820,clock:{time}});
  const date=new Date(time-12*86400000);
  expect(old.texts()).toContain(date.toLocaleDateString(undefined,{month:"short",day:"numeric"}));
});

test("sidebar language switches project actions, chat details and paging without resetting the list", async () => {
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:800,height:950});
  const key=JSON.stringify(["m","p"]);
  await app.press("id:register");
  await app.hover("id:more-chats-p");
  expect(app.texts()).toContain("11 more chats");
  await app.press("id:zh-project");
  await app.hover("id:more-chats-p");
  expect(app.texts()).toContain("还有 11 个对话");
  expect(app.accessibility("id:project-menu-p")?.name).toBe("MyProject 的操作");
  await app.hover("id:project-header-"+key);
  expect(app.texts()).toContain("21 个会话");
  await app.press("id:project-menu-p");
  expect(app.texts()).toContain("编辑项目");
  expect(app.texts()).toContain("置顶项目");
  await app.keyboard.press("escape");
  await app.hover("id:session-row-0");
  expect(app.accessibility("id:session-card-0")?.name).toBe("Chat 1 的详情");
  await app.press("id:session-menu-0");
  expect(app.texts()).toContain("重命名");
  expect(app.texts()).toContain("归档");
  await app.keyboard.press("escape");
  await app.press("id:more-chats-p");
  expect(app.accessibility("id:more-chats-p")?.name).toBe("在 MyProject 中再显示 1 个对话");
  // This fixture puts its controls above the list without a scroll container.
  const expanded=await open("./Projects.fixture.tsx",{platform:"windows",width:800,height:1300});
  await expanded.press("id:register");
  await expanded.press("id:more-chats-p");
  await expanded.press("id:zh-project");
  expect(expanded.texts()).toContain("Chat 20");
  await expanded.hover("id:more-chats-p");
  expect(expanded.texts()).toContain("还有 1 个对话");
});

test("restoring the oldest chat keeps the project batch and Show more available",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:800,height:970});
  await app.press("id:register");
  await app.press("id:restore-oldest");
  expect(app.texts()).toContain("Selected: 20");
  expect(app.texts()).toContain("11 more chats");
  expect(app.layout("id:session-row-20")).toBeNull();
  await app.press("id:more-chats-p");
  expect(app.texts()).toContain("1 more chat");
  await app.press("id:more-chats-p");
  expect(app.layout("id:session-row-20")).not.toBeNull();
  expect(app.layout("id:more-chats-p")).toBeNull();
});

test("project registration gates the sidebar and more chats reveals a batch at a time", async () => {
  const app = await open("./Projects.fixture.tsx", { platform: "windows", width: 800, height: 950 });
  expect(app.texts().includes("Chat 1")).toBe(false);
  await app.press("id:register");
  expect(app.texts()).toContain("MyProject");
  expect(app.texts()).toContain("Chat 10");
  expect(app.texts().includes("Chat 11")).toBe(false);
  await app.hover("id:more-chats-p");
  expect(app.texts()).toContain("11 more chats");
  await app.press("id:more-chats-p");
  expect(app.texts()).toContain("Chat 20");
  expect(app.texts().includes("Chat 21")).toBe(false);
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("opened:10");
  await app.press("id:more-chats-p");
  expect(app.texts()).toContain("Chat 21");
  expect(app.layout("id:more-chats-p")).toBeNull();
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("opened:10,opened:20");
});

test("sidebar hover uses the selected language for both timestamps",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:800,height:600});
  await app.press("id:zh");
  await app.hover("id:session-row-fixture");
  await app.waitFor("id:session-card-fixture");
  expect(app.texts().some(t=>/^开始于 2\s*小时前 · \d{4}年/.test(t))).toBe(true);
  expect(app.texts().some(t=>t.startsWith("最近活动 现在 · "))).toBe(true);
  await app.keyboard.press("f4");
  expect(app.texts().some(t=>t.startsWith("開始元: "))).toBe(true);
  expect(app.texts().some(t=>/^開始 2\s*時間前 · \d{4}\//.test(t))).toBe(true);
  expect(app.texts().some(t=>t.startsWith("最終動作 今 · "))).toBe(true);
  await app.keyboard.press("f3");
  expect(app.texts()).toContain("Started from: Codex CLI");
  expect(app.texts().some(t=>t.startsWith("Started 2 hours ago · "))).toBe(true);
});

test("sidebar hover swaps status for provider and time for actions", async () => {
  const app = await open("./Controls.fixture.tsx", { platform: "windows", width: 800, height: 600 });
  const opacity = (id: string) => app.viewStyle("id:session-" + id + "-fixture")?.effectiveOpacity;
  const row = () => ["status", "provider", "time", "menu"].map(opacity);
  expect(row()).toEqual([1, 0, 1, 0]);
  await app.hover("id:session-row-fixture");
  await app.wait(60);
  expect(app.texts()).toContain("C:/work/kax");
  expect(app.texts()).toContain("Started from: Codex CLI");
  expect(app.texts().some(t=>t.startsWith("Started 2 hours ago · "))).toBe(true);
  expect(app.texts().some(t=>t.startsWith("Last active now · "))).toBe(true);
  expect(row()).toEqual([0, 1, 0, 1]);
  expect(opacity("pin")).toBe(1);
  await app.press("id:session-pin-fixture");
  await app.press("id:session-menu-fixture");
  expect(app.texts()).toContain("Unpin");
  await app.press("id:session-menu-pin-fixture");
  await app.hover("id:draft-attach-btn");
  expect(row()).toEqual([1, 0, 1, 0]);
});

test("compact settings switch sections without squeezing the project name or losing edits", async () => {
  const app = await open("./Projects.fixture.tsx",{platform:"windows",width:430,height:800});
  await app.press("id:existing-projects");
  await app.press("id:edit-p");
  expect(app.layout("id:project-name")!.width).toBeGreaterThan(200);
  await app.type("id:project-name"," Wave");
  await app.press("id:project-section-picker");
  await app.press("id:project-nav-Folders");
  expect(app.texts()).toContain("No folders on this machine yet.");
  await app.press("id:project-section-picker");
  await app.press("id:project-nav-General");
  expect(app.value("id:project-name")).toBe("New Wave");
});

test("keybinding editor restores saved shortcuts without hijacking plain text",()=>{
  const swapped=normalizeSettings(JSON.parse('{"keybindings":{"navBack":"alt+right","navForward":"alt+left"}}'));
  expect(swapped.keybindings?.navBack).toBe("alt+right");
  expect(swapped.keybindings?.navForward).toBe("alt+left");
  const saved=normalizeSettings(JSON.parse('{"keybindings":{"toggleSidebar":"ctrl+shift+y","openSearch":"a","navForward":"shift+a"}}'));
  expect(saved.keybindings?.toggleSidebar).toBe("ctrl+shift+y");
  expect(saved.keybindings?.openSearch).toBe("ctrl+shift+f");
  expect(saved.keybindings?.navForward).toBe("alt+right");
});

test("keybinding editor navigation follows registered chats and close returns home",async()=>{
  const app=await open("./Bindings.fixture.tsx",{platform:"windows",width:1050,height:750});
  await app.press("id:alpha");
  await app.press("id:beta");
  await app.keyboard.press("alt+left");
  expect(app.texts()).toContain("Active: alpha");
  await app.keyboard.press("alt+right");
  expect(app.texts()).toContain("Active: beta");
  await app.keyboard.press("ctrl+w");
  expect(app.texts()).toContain("Active: home");
  await app.keyboard.press("alt+left");
  expect(app.texts()).toContain("Active: beta");
});

test("workspace shortcuts allow history while typing but leave Close to the field",async()=>{
  const app=await open("./Bindings.fixture.tsx",{platform:"windows",width:1050,height:750});
  await app.press("id:alpha");
  await app.press("id:beta");
  await app.type("id:field","message");
  await app.keyboard.press("ctrl+w");
  expect(app.texts()).toContain("Active: beta");
  await app.keyboard.press("alt+left");
  expect(app.texts()).toContain("Active: alpha");
  await app.keyboard.press("alt+right");
  expect(app.texts()).toContain("Active: beta");
});

test("workspace shortcuts leave terminal control keys to the shell",async()=>{
  const app=await open("./Bindings.fixture.tsx",{platform:"windows",width:1050,height:750});
  await app.press("id:alpha");
  await app.press("id:shell");
  await app.keyboard.press("ctrl+b");
  expect(app.texts()).toContain("Terminal: "+JSON.stringify("\x02"));
  expect(app.texts()).toContain("Sidebar: shown");
  await app.keyboard.press("ctrl+w");
  expect(app.texts()).toContain("Active: alpha");
});

test("workspace shortcuts yield to the rail inbox",async()=>{
  const app=await open("./App.tsx",{platform:"windows",width:1200,height:820,storage:setupDeferred});
  await app.waitFor("id:rail-approvals-btn");
  await app.press("id:rail-approvals-btn");
  await app.waitFor("id:inbox-close");
  await app.keyboard.press("ctrl+b");
  expect(app.layout("id:sidebar-collapse-btn")).not.toBeNull();
  await app.press("id:inbox-close");
  await app.keyboard.press("ctrl+b");
  expect(app.layout("id:sidebar-collapse-btn")).toBeNull();
});

test("workspace shortcuts toggle the sidebar and search without losing draft text",async()=>{
  const app=await open("./App.tsx",{platform:"windows",width:1200,height:820,storage:setupDeferred});
  await app.waitFor("id:new-chat-btn");
  await app.press("id:new-chat-btn");
  await app.type("id:draft-prompt-input","still writing");
  await app.keyboard.press("ctrl+alt+b");
  await app.waitFor("id:rail-edge");
  await app.keyboard.press("ctrl+alt+b");
  await app.waitFor("id:workspace-rail");
  await app.keyboard.press("ctrl+b");
  expect(app.layout("id:sidebar-collapse-btn")).toBeNull();
  await app.keyboard.press("ctrl+b");
  await app.waitFor("id:sidebar-collapse-btn");
  await app.keyboard.press("ctrl+shift+f");
  await app.waitFor("id:global-search-input");
  await app.keyboard.press("ctrl+alt+b");
  expect(app.layout("id:rail-edge")).toBeNull();
  await app.press("id:workspace-dialog-close");
  expect(app.value("id:draft-prompt-input")).toBe("still writing");
});

test("workspace shortcuts leave Quick Setup in control",async()=>{
  const app=await open("./App.tsx",{platform:"windows",width:1200,height:820});
  await app.waitFor("id:setup-later");
  await app.keyboard.press("ctrl+alt+b");
  expect(app.layout("id:rail-edge")).toBeNull();
  await app.keyboard.press("escape");
  await app.waitUntil(()=>!app.layout("id:quick-setup"));
});

test("keybinding editor localizes capture and resets only the shortcuts",async()=>{
  const app=await open("./Fonts.fixture.tsx",{platform:"windows",width:1060,height:850});
  await app.press("id:edit");
  await app.press("id:settings-language");
  await app.press("id:language-zh-CN");
  await app.press("id:settings-font-display");
  await app.press("id:font-choice-Fraunces");
  await app.press("id:settings-nav-keybindings");
  expect(app.texts()).toContain("搜索全部会话");
  expect(app.texts().filter(t=>t==="恢复默认").length).toBe(1);
  await app.press("id:bind-openSearch");
  expect(app.texts()).toContain("请按下按键...");
  await app.keyboard.press("a");
  expect(app.texts().some(t=>t.startsWith("该按键会输入文本"))).toBe(true);
  await app.keyboard.press("ctrl+shift+y");
  expect(app.texts()).toContain("Ctrl+Shift+Y");
  await app.press("id:bindings-reset");
  expect(app.texts()).toContain("Ctrl+Shift+F");
  await app.press("id:settings-nav-appearance");
  expect(app.texts()).toContain("Fraunces");
  expect(app.texts()).toContain("主题");
});

test("keybinding editor rejects bare keys and rebinds a live rail action until reset",async()=>{
  const app=await open("./App.tsx",{platform:"windows",width:1200,height:820});
  await app.waitFor("id:setup-later");
  await app.press("id:setup-later");
  await app.press("id:rail-settings-btn");
  await app.press("id:settings-nav-keybindings");
  await app.press("id:bind-toggleRailAutoHide");
  await app.keyboard.press("a");
  expect(app.texts().some(text=>text.startsWith("That key types text."))).toBe(true);
  await app.keyboard.press("ctrl+shift+y");
  expect(app.texts()).toContain("Ctrl+Shift+Y");
  await app.press("id:settings-close-btn");
  await app.keyboard.press("ctrl+alt+b");
  expect(app.layout("id:rail-edge")).toBeNull();
  await app.keyboard.press("ctrl+shift+y");
  await app.waitFor("id:rail-edge");
  await app.keyboard.press("ctrl+shift+y");
  await app.press("id:rail-settings-btn");
  await app.press("id:settings-nav-keybindings");
  await app.press("id:bindings-reset");
  await app.press("id:settings-close-btn");
  await app.keyboard.press("ctrl+alt+b");
  await app.waitFor("id:rail-edge");
});

test("app and machine settings use compact navigation in a 576px or narrower frame", async () => {
  const app = await open("./App.tsx",{platform:"windows",width:640,height:780,storage:setupDeferred});
  await app.waitFor("id:rail-settings-btn");
  await app.waitUntil(()=>{const node=app.accessibility("id:nav-machine-settings-btn");return !!node && !node.disabled;});
  await app.press("id:rail-settings-btn");
  await app.waitFor("id:settings-section-picker");
  expect(app.layout("id:settings-rail")).toBeNull();
  await app.press("id:settings-section-picker");
  await app.press("id:settings-nav-keybindings");
  expect(app.layout("id:bind-navBack")).not.toBeNull();
  expect(app.layout("id:settings-reset-btn")).toBeNull();
  await app.press("id:settings-close-btn");
  await app.press("id:nav-machine-settings-btn");
  await app.waitFor("id:machine-section-picker");
  expect(app.layout("id:machine-settings-rail")).toBeNull();
  await app.press("id:machine-section-picker");
  await app.press("id:machine-nav-permissions");
  expect(app.texts()).toContain("Full access");
});

test("desktop panels fit and center in the available window", async () => {
  for (const [width, height] of [[1440, 880], [800, 500]]) {
    const app = await open("./App.tsx", { platform: "windows", width, height,storage:setupDeferred });
    await app.waitFor("id:rail-settings-btn");
    await app.waitUntil(()=>{const node=app.accessibility("id:nav-machine-settings-btn");return !!node && !node.disabled;});
    for (const [trigger, dialog, close] of [
      ["rail-settings-btn", "settings-rail", "settings-close-btn"],
      ["nav-machine-settings-btn", "machine-settings-header", "machine-settings-close-btn"],
    ]) {
      await app.press("id:" + trigger);
      await app.waitFor("id:"+dialog);
      const panel = app.layout("id:" + dialog)!;
      // Dialog itself is the overlay. Measure the visible panel via its first child.
      const border = dialog === "settings-rail" ? 0 : 1;
      expect([panel.x - border, panel.y - border]).toEqual(width === 1440 ? [310, 160] : [40, 50]);
      if (dialog === "settings-rail") expect(panel.height).toBe(height === 880 ? 560 : 400);
      else expect(panel.width).toBe(width === 1440 ? 818 : 718);
      await app.press("id:" + close);
    }
  }
});

test("1:1 Visual Parity Headless UI: Sidebar collapse, Workspace Pages, DraftPanel, dual-pane Settings & Machine dialogs", async () => {
  const app = await open("./App.tsx", {
    platform: "windows",
    width: 1440,
    height: 880,
  });

  // 1. Sidebar collapse & restore
  await app.waitFor("id:setup-later");
  await app.keyboard.press("escape");
  await app.waitUntil(()=>!app.layout("id:quick-setup"));
  expect(app.layout("id:workspace-session-column")?.x).toBe(386);
  await app.press("id:sidebar-collapse-btn");
  await app.press("id:header-restore-sidebar-btn");

  // 2. Navigate Workspace Pages via Tauri entry points (Search button, Archived nav, + Projects)
  await app.press("id:sidebar-search-page-btn");
  expect(app.texts()).toContain("Search all chats");
  await app.waitFor("id:search-option-from");
  await app.keyboard.press("escape");
  await app.waitUntil(()=>app.layout("id:search-option-from")===null);
  await app.press("id:search-facet-vendor:claude");
  await app.press("id:workspace-dialog-close");
  await app.press("id:add-project-btn");
  expect(app.texts()).toContain("New project");
  expect(app.texts()).toContain("One machine, as many folders as you like");
  await app.press("id:nav-archived-btn");
  expect(app.texts()).toContain("Archived");
  await app.press("id:workspace-page-close-btn");

  // 2b. Centered Tauri DraftPanel with an explained paperclip when no folder is selected.
  await app.press("id:new-chat-btn");
  expect(app.layout("id:draft-card")?.width).toBe(672);
  expect(app.texts()).toContain("What are we working on?");
  const reason="Choose a folder first - attached files are saved in it.";
  expect(app.accessibility("id:draft-attach-btn")?.disabled).toBe(true);
  expect(app.accessibility("id:draft-attach-btn")?.description).toBe(reason);
  await app.hover("id:draft-attach-btn");
  await app.waitFor("text:"+reason);
  expect(app.enabled("id:draft-attach-btn")).toBe(false);

  // 2c. Notification Inbox popover from WorkspaceRail bell
  await app.press("id:rail-approvals-btn");
  expect(app.texts()).toContain("No notifications yet.");
  await app.press("id:inbox-close");

  // 3. Rail Settings gear -> dual-pane SettingsModal (breadcrumb + palette swatches + About)
  await app.press("id:rail-settings-btn");
  expect(app.texts()).toContain("Theme");
  expect(app.texts()).toContain("Alaya Lab");
  await app.press("id:settings-palette");
  await app.press("id:settings-preset-quiet-editorial");
  await app.press("id:settings-font-inc");
  expect(app.texts()).toContain("14px");
  await app.press("id:settings-nav-notifications");
  await app.press("id:settings-stall-minutes");
  await app.press("id:stall-after-15");
  expect(app.texts()).toContain("After 15 min");
  await app.press("id:settings-nav-keybindings");
  await app.press("id:bindings-reset");
  await app.press("id:settings-nav-about");
  expect(app.texts()).toContain("ABOUT KAX");
  expect(app.layout("id:settings-reset-btn")).toBeNull();
  await app.press("id:settings-nav-appearance");
  expect(app.texts()).toContain("14px");
  await app.press("id:settings-nav-notifications");
  expect(app.texts()).toContain("After 15 min");
  await app.press("id:settings-close-btn");

  // 4. Dual-pane MachineSettingsDialog
  await app.press("id:nav-machine-settings-btn");
  expect(app.texts()).toContain("MACHINE IDENTITY");
  await app.press("id:machine-nav-daemon");
  expect(app.texts()).toContain("DAEMON ENGINE");
  await app.press("id:machine-nav-providers");
  await app.press("id:models-codex");
  // Provider controls appear after the local daemon has identified this machine.
  await app.waitUntil(()=>app.texts().includes("Models"));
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

  const conn = JSON.parse(await client.connect(null, null, null)) as { connected: boolean };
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

test("closing Projects resumes a registered chat or a draft after the selected folder disappears",()=>{
  for (const remaining of [false,true]) {
    const {store,local}=connectedStore();
    store.selectedSessionId.set(null);
    store.draftMode.set(false);
    store.machineFilter.set("local");
    const update=(ids:string[])=>{
      local.emit({type:"project.list.result",projects:ids.map(id=>({projectId:id,machineId:"desk",name:id,path:"/"+id}))});
      local.emit({type:"session.list.result",sessions:ids.map(id=>({sessionId:id,projectId:id,machineId:"desk",
        vendor:"codex",cwd:"/"+id,lastSeq:0,state:"alive"}))});
    };
    update(["gone"]);
    expect(store.activeSession()?.sessionId).toBe("gone");
    store.openWorkspacePage("projects");
    update(remaining?["kept"]:[]);
    expect(store.activeWorkspacePage()).toBe("projects");
    store.closeWorkspacePage();
    expect(store.activeSession()?.sessionId).toBe(remaining?"kept":undefined);
    expect(store.draftMode()).toBe(!remaining);
    store.openNewChatDraft();
    store.draftText.set("Keep this draft");
    store.openWorkspacePage("projects");
    store.closeWorkspacePage();
    expect(store.draftMode()).toBe(true);
    expect(store.draftText()).toBe("Keep this draft");
  }
});

test("shared workspace keeps the relay chat when the local roster lists then drops the same session ID",()=>{
  const {store,local,relay,summary}=sharedDraft();
  store.selectSession("chat");
  store.composerDraft.set("relay draft");
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:1,
    event:{kind:"permission_request",data:{requestId:"relay-request",tool:"Read"}}});
  local.emit({type:"project.list.result",projects:[{projectId:"local",machineId:"desk",name:"Personal",path:"/repo"}]});
  const copy={...summary,machineId:"desk",name:"Personal"};
  const register=()=>local.emit({type:"session.list.result",sessions:[copy]});
  register();
  local.emit({type:"session.event",sessionId:"chat",seq:1,
    event:{kind:"permission_request",data:{requestId:"local-request",tool:"Edit"}}});
  register();
  expect(store.listed().map(s=>s.machineId)).toEqual(["a"]);
  expect(store.activeSession()?.origin).toBe("relay");
  expect(store.composerDraft()).toBe("relay draft");
  expect(store.permission()?.requestId).toBe("relay-request");
  local.emit({type:"session.list.result",sessions:[]});
  expect(store.selectedSessionId()).toBe("chat");
  register();
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[]});
  expect(store.activeSession()).toBeNull();
  store.switchWorkspace("local");
  store.selectSession("chat");
  expect(store.activeSession()?.origin).toBe("local");
  expect(store.composerDraft()).toBe("");
  expect(store.permission()?.requestId).toBe("local-request");
});

test("a pending local keep-copy survives a visit to a shared workspace and reports the local reply",()=>{
  const {store,local,summary,calls}=sharedDraft();
  store.switchWorkspace("local");
  local.emit({type:"project.list.result",projects:[{projectId:"local",machineId:"desk",name:"Personal",path:"/repo"}]});
  local.emit({type:"session.list.result",sessions:[{...summary,machineId:"desk",vendor:"claude",state:"dead",cleanupThreat:{daysLeft:1}}]});
  store.selectSession("chat");
  store.keepCopy(store.cleanupHint()!.key);
  expect(calls).toContain("local:copy:chat");
  store.switchWorkspace("all","w");
  local.emit({type:"session.event",sessionId:"chat",requestId:"copy-"+calls.length,
    seq:-1,event:{kind:"error",data:{message:"Local copy unavailable"}}});
  store.switchWorkspace("local");
  store.selectSession("chat");
  expect(store.cleanupHint()?.error).toBe("Local copy unavailable");
});

test("losing workspace access cannot select a local copy of the open relay session",async()=>{
  const {store,local,relay,summary}=sharedDraft();
  local.emit({type:"project.list.result",projects:[{projectId:"local",machineId:"desk",name:"Personal",path:"/repo"}]});
  local.emit({type:"session.list.result",sessions:[{...summary,machineId:"desk"}]});
  store.selectSession("chat");
  expect(store.activeSession()?.origin).toBe("relay");
  Object.assign(relay,{orgTree:async()=>JSON.stringify({workspaces:[]})});
  await store.shared.refresh();
  expect(store.shared.selected()).toBe("");
  expect(store.activeSession()).toBeNull();
});

test("closing Projects returns to Home only when the owning relay machine dropped the chat",()=>{
  const {store,relay}=sharedDraft();
  store.draftMode.set(false);
  store.selectedSessionId.set("chat");
  store.openWorkspacePage("projects");
  relay.emit({type:"session.list.result",sourceMachineId:"b",sessions:[]});
  expect(store.activeSession()?.machineId).toBe("a");
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[]});
  expect(store.activeWorkspacePage()).toBe("projects");
  store.closeWorkspacePage();
  expect(store.activeWorkspacePage()).toBe("home");
  expect(store.selectedSessionId()).toBeNull();
});

test("startup restores the selected registered chat in either roster order and ignores hidden or foreign matches",()=>{
  const boot=(machineId="laptop")=>{
    const {store,local,calls}=connectedStore();
    store.selectedSessionId.set(null);
    store.draftMode.set(false);
    store.machineFilter.set("local");
    const projects=()=>local.emit({type:"project.list.result",projects:[{projectId:"p",machineId,name:"Project",path:"/repo"}]});
    const chats=(patch={})=>local.emit({type:"session.list.result",sessions:["first","chosen"].map(sessionId=>({
      machineId,sessionId,vendor:"codex",cwd:"/repo",lastSeq:0,state:"alive",...(sessionId==="chosen"?patch:{}),
    }))});
    return {store,projects,chats,calls};
  };
  const original=boot();
  original.projects();
  original.chats();
  original.store.selectSession("chosen");
  const selectionMemory=original.store.settings().selectionMemory;
  for(const order of ["chats","projects","other-host","done","unregistered","draft","dialog"]) {
    const {store,projects,chats,calls}=boot(order==="other-host"?"other":"laptop");
    store.settings.update(s=>({...s,selectionMemory}));
    if(order==="dialog")store.openWorkspacePage("search");
    if(order==="chats" || order==="draft"){
      chats();
      expect(store.activeSession()).toBeNull();
      if(order==="draft")store.draftMode.set(true);
      projects();
    } else {
      projects();
      chats(order==="done"?{done:true}:order==="unregistered"?{cwd:"/outside"}:{});
    }
    if(order==="dialog"){
      expect(store.activeSession()).toBeNull();
      store.closeWorkspaceDialog();
    }
    const expected=order==="draft"?undefined:["projects","chats","dialog"].includes(order)?"chosen":"first";
    expect(store.activeSession()?.sessionId).toBe(expected);
    expect(calls.filter(c=>c==="local:attach").length).toBe(expected?1:0);
    expect(store.settings().selectionMemory).toEqual(selectionMemory);
  }
});

test("startup restores relay chats only in their original workspace and account",()=>{
  const boot=(account:string,workspace:string)=>{
    const {store,relay,summary}=sharedDraft();
    store.relayAccountId.set(account);
    store.relayUrl.set("https://relay.example");
    store.shared.selected.set(workspace);
    store.machineFilter.set("a");
    store.selectedSessionId.set(null);
    store.draftMode.set(false);
    const chats=()=>relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[
      {...summary,sessionId:"first"},{...summary,sessionId:"second"},
    ]});
    return {store,chats};
  };
  const original=boot("one","w");
  original.chats();
  original.store.selectSession("second");
  const selectionMemory=original.store.settings().selectionMemory;
  for(const [account,workspace,expected] of [["one","w","second"],["two","w","first"],["one","","first"]]){
    const {store,chats}=boot(account,workspace);
    store.settings.update(s=>({...s,selectionMemory}));
    chats();
    expect(store.activeSession()?.sessionId).toBe(expected);
  }
});

function connectedStore(draftStorage?:Parameters<typeof createKaxStore>[2]) {
  const assistance:Record<string,unknown>[]=[];
  const calls: string[] = [];
  const efforts:(string|null|undefined)[] = [];
  const languages:(string|null|undefined)[] = [];
  const recipients:unknown[] = [];
  const branches: Record<string,unknown>[] = [];
  const rewinds: Record<string,unknown>[] = [];
  function fake(origin: string) {
    let receive: (raw: string) => void;
    return {
      roundReads:[] as string[],
      readRounds(machine:string,sessionId:string,round?:string,cursor?:string) {
        this.roundReads.push([machine,sessionId,round,cursor].join("|"));
        return "page-"+this.roundReads.length;
      },
      relayUserId: "me",
      keyboardAction(...args:string[]){calls.push([origin,...args].join(":"));},
      agentTerminal(...args:string[]){calls.push([origin,...args].join(":"));},
      promptAction(raw:string){
        const input=JSON.parse(raw);
        const requestId=input.cancel ?? "assist-"+(assistance.length+1);
        assistance.push({...input,origin,requestId});
        return requestId;
      },
      reconnectProject(...args:string[]) {calls.push([origin,"reconnect",...args].join(":"));},
      setDone(...args:unknown[]) {calls.push([origin,"done",...args].join(":"));return "file-"+calls.length;},
      renameSession(...args:unknown[]) {calls.push([origin,"name",...args].join(":"));return "name-"+calls.length;},
      recoveryId:()=>"operation-"+(rewinds.length+1),
      studioRead(...args:string[]) {calls.push([origin,"studio",...args].join(":"));return "studio-request";},
      studioTask(id:string,text:string,name:string){calls.push([origin,"studio-task",id,text,name].join(":"));return "turn";},
      messageCoins(machine:string,id:string,root:string,action:string) {
        const key=[origin,machine,id,root,action,calls.length].join(":");
        calls.push(key);
        return key;
      },
      readProviders:()=>"provider-config",
      probeProviders(machine:string) {calls.push(origin+":probe:"+machine);return "probe-"+calls.length;},
      switchProfile(id:string,profile:string) {calls.push(origin+":profile:"+id+":"+profile);},
      switchProvider(raw:string) {calls.push(origin+":switch");branches.push(JSON.parse(raw));},
      rewindSession(raw:string) { rewinds.push(JSON.parse(raw)); },
      sendRecovered(machine:string,id:string,text:string,mid:string,effort?:string,language?:string) {
        languages.push(origin==="relay"?language:effort);
        calls.push([origin,machine,id,text,mid].join(":"));
      },
      onEvent(handler: typeof receive) { receive = handler; },
      emit(msg: object) { receive(JSON.stringify(msg)); },
      queueAction(id:string, action:string, entry:string|null) { calls.push([origin,id,action,entry].join(":")); },
      sendInput(_sid: string, text: string, third:boolean|null, fourth?:boolean|string, fifth?:string,sixth?:string,seventh?:string) {
        languages.push(origin==="relay"?sixth:seventh);
        efforts.push(origin==="relay"?fifth:sixth);
        recipients.push(JSON.parse((origin==="relay" ? String(fourth??"[]") : fifth??"[]")));
        calls.push(origin + ((origin==="relay"?third:fourth) ? ":steer:" : ":") + text);
        return "input-" + calls.length;
      },
      setModel() { calls.push(origin + ":model"); },
      rebindModel(id:string,model:string) { calls.push(origin+":rebind:"+id+":"+model); },
      refreshMcp(id:string,restart:boolean) { calls.push(origin+":"+id+":"+(restart?"restart":"refresh")); },
      grantRole(id:string,user:string,role:string) { calls.push([origin,id,user,role].join(":")); },
      resumeSession(id:string) {calls.push(origin+":resume:"+id); return "resume-1";},
      keepCopy(id:string) {calls.push(origin+":copy:"+id); return "copy-"+calls.length;},
      readTaskOutput(machine:string,id:string,task:string,offset?:number|null) {
        calls.push([origin,machine,id,task,offset??"tail"].join(":"));
        return "read-"+calls.length;
      },
      setPermissionMode() { calls.push(origin + ":mode"); },
      decidePermission(machine:string) { calls.push(origin + ":decide:" + machine); },
      answerQuestion(machine:string,id:string,req:string) {calls.push([origin,machine,id,req].join(":"));},
      interruptSession() { calls.push(origin + ":interrupt"); },
      stopSubagent(parent:string, child:string) { calls.push([origin,parent,child].join(":")); },
      contextControl(id:string, action:string) {
        calls.push([origin,id,action].join(":"));
        return "ctx-"+calls.length;
      },
      takeoverSession(_id: string,kill: boolean) { calls.push(origin + (kill ? ":force" : ":normal")); return "take-" + calls.length; },
      sendShellInput() { calls.push(origin + ":shell"); },
      attachSession() { calls.push(origin + ":attach"); },
      spawnSession() { calls.push(origin + ":spawn"); return "start"; },
      vetFolders(_machine:string,_paths:string[],request:string) {calls.push(request);},
      branchSession(raw:string, exporting:boolean) {
        calls.push(origin + (exporting ? ":export" : ":branch"));
        branches.push(JSON.parse(raw));
        return "branch-" + branches.length;
      },
      uploadAttachment: async (machine:string, cwd:string, name:string, data:string) => {
        calls.push([origin,machine,cwd,name,data].join(":"));
        return cwd + "/.kax/attachments/test-" + name;
      },
      listDir: async () => "{}",
      vcsStatus: async () => "{}",
    };
  }
  const local = fake("local");
  const relay = fake("relay");
  const store = createKaxStore(local as unknown as KaxClient, relay as unknown as RelayFleetClient,draftStorage);
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  store.connectionState.set("connected");
  store.relayState.set("connected");
  store.remoteMachines.set([{machineId:"a", name:"Alpha", online:true, capabilities:[]}]);
  store.shared.permissions.set({a:"write"});
  const summary = {sessionId:"chat",machineId:"a",state:"alive",vendor:"codex",cwd:"/repo",lastSeq:0};
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[
    {projectId:"alpha",machineId:"a",name:"Alpha",path:"/repo"},
  ]});
  const roster = (changes = {}) => relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[{...summary,...changes}]});
  store.draftMode.set(true);
  roster();
  store.selectedSessionId.set("chat");
  return {store, calls, local, relay, summary, roster, branches, recipients,efforts,languages,rewinds,assistance};
}

test("sidebar fallback titles use the first human prompt from the same machine",async()=>{
  const {store,relay}=connectedStore();
  const row=store.sessions()[0];
  expect(store.sessionTitle(row)).toBe("Untitled session");
  const control="<codex_internal_context>metadata</codex_internal_context>";
  [control, "   Check\n the    logs  ", "Later prompt"].forEach((text,index)=>
    relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:index+1,event:{kind:"user_message",data:{text}}}));
  await new Promise(resolve=>setTimeout(resolve,80));
  expect(store.sessionTitle(row)).toBe("Check the logs");
  expect(store.sessionTitle({...row,title:control,name:control})).toBe("Check the logs");
  expect(store.sessionTitle({...row,title:"Derived"})).toBe("Derived");
  expect(store.sessionTitle({...row,title:"Derived",name:"Custom"})).toBe("Custom");
  expect(store.sessionTitle({...row,machineId:"b"})).toBe("Untitled session");
  expect(store.sessionTitle({...row,origin:"local"})).toBe("Untitled session");
});

test("checkout filing follows nested folder claims without crossing a workspace or machine",async()=>{
  const {store,relay,summary}=connectedStore();
  const createdAt="2026-12-01T00:00:00Z";
  const project=(workspaceId:string,name:string,machineId:string,path:string)=>({
    workspaceId,name,createdAt,projectId:name,
    checkouts:[{machineId,path,daemonProjectId:name,projectId:name,checkoutId:name,createdAt}],
  });
  store.shared.workspaces.set([
    {workspaceId:"studio",name:"Studio",role:"owner",projects:[
      project("studio","App","a","/repo"),project("studio","Docs","a","/repo/docs")]},
    {workspaceId:"other",name:"Other",role:"owner",projects:[
      project("other","Secret","a","/repo/docs/internal"),project("other","Remote","b","/repo/docs/public"),
      project("other","App","a","/repo")]},
  ]);
  store.switchWorkspace("all","studio");
  const rows=[
    ["moved","App","/repo/docs/public"],
    ["tree","App","/trees/work"],
    ["private","App","/repo/docs/internal/tools"],
    ["elsewhere","Secret","/repo"],
  ].map(([sessionId,projectId,cwd])=>({...summary,sessionId,projectId,cwd}));
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:rows});
  expect(store.listed().map(s=>s.sessionId).sort()).toEqual(["moved","tree"]);
  const groups=sessionList(store,{}).groups;
  expect(groups.find(g=>g.label==="Docs")?.sessions.map(s=>s.sessionId)).toEqual(["moved"]);
  expect(groups.find(g=>g.label==="App")?.sessions.map(s=>s.sessionId)).toEqual(["tree"]);
  store.selectSession("private",true);
  store.selectSession("elsewhere",true);
  expect(relay.roundReads).toEqual([]);
  store.selectSession("moved",true);
  expect(relay.roundReads).toEqual(["a|moved||recent:"]);
  const roster=store.remoteMachines();
  store.remoteMachines.set(roster.map(m=>({...m,workspaceId:"other"})));
  expect(store.listed()).toEqual([]);
  store.remoteMachines.set(roster);
  let accessRows=[{machineId:"a",permission:"write",projectWorkspaceId:"studio"}];
  Object.assign(relay,{machineAccess:async()=>JSON.stringify(accessRows)});
  await store.shared.loadAccess();
  expect(store.listed().length).toBe(2);
  accessRows=[];
  await store.shared.loadAccess();
  expect(store.listed()).toEqual([]);
  accessRows=[{machineId:"a",permission:"write",projectWorkspaceId:"studio"}];
  await store.shared.loadAccess();
  const [studio,other]=store.shared.workspaces();
  store.shared.workspaces.set([studio,{...other,projects:[...other.projects,
    project("other","Transferred","a","/repo/docs/public")]}]);
  expect(store.listed().map(s=>s.sessionId)).toEqual(["tree"]);
  const head={seq:1,ts:createdAt,event:{kind:"user_message",data:{text:"Earlier chat"}}};
  relay.emit({type:"session.rounds.result",sourceMachineId:"a",machineId:"a",sessionId:"moved",
    requestId:"page-1",hasMore:false,rounds:[{id:"before",head,tail:head,prompt:head,
      startedAt:createdAt,endedAt:createdAt,toolCalls:0,complete:true,truncated:false}],events:[],count:1});
  await new Promise(done=>setTimeout(done,10));
  expect(store.roundHistory.index()).toEqual([]);
});

test("older round index separates a long gap before live replay and preserves prompt navigation",async()=>{
  const {store,relay}=connectedStore();
  store.draftMode.set(false);
  function prompt(hour:number,text:string) {
    return {seq:1,ts:new Date(2026,3,10,hour).toISOString(),event:{kind:"user_message",data:{text}}};
  }
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",...prompt(15,"Live")});
  await new Promise(done=>setTimeout(done,10));
  const rounds=[prompt(9,"First"),prompt(12,"Second"),prompt(13,"Third")].map(head=>({
    id:head.event.data.text,head,tail:head,prompt:head,startedAt:head.ts,endedAt:head.ts,toolCalls:0,complete:true,truncated:false,
  }));
  relay.emit({type:"session.rounds.result",sessionId:"chat",machineId:"a",sourceMachineId:"a",requestId:"page-1",
    rounds,events:[],hasMore:false,count:3});
  await new Promise(done=>setTimeout(done,10));
  const {items,roundDisplayIndices}=store.activeTranscriptDisplay();
  expect(items.filter(row=>row.kind==="time_divider").map(row=>row.at)).toEqual([rounds[1].startedAt,prompt(15,"Live").ts]);
  expect(roundDisplayIndices.map(i=>{
    const row=items[i];
    return row.kind==="history" && row.part==="prompt"?row.preview.prompt:row.kind==="entry"?row.entry.text:"";
  })).toEqual(["First","Second","Third","Live"]);
});

test("older round index binds pages to the active host, skips repeated replay and keeps tools out of live state",async()=>{
  const {store,relay}=connectedStore();
  store.draftMode.set(false);
  const ts="2026-10-23T08:12:00Z";
  const prompt={seq:1,ts,event:{kind:"user_message",data:{text:"Live"}}};
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",...prompt});
  const row=(id:string,title:string)=>{
    const head={...prompt,event:{kind:"user_message",data:{text:title}}};
    return {id,head,prompt:head,tail:head,startedAt:ts,endedAt:ts,toolCalls:0,complete:true,truncated:false};
  };
  const deliver=(requestId:string,sourceMachineId:string,rounds:object[],cursor?:string)=>relay.emit({
    type:"session.rounds.result",sessionId:"chat",machineId:"a",sourceMachineId,requestId,rounds,
    events:[],cursor,hasMore:!!cursor,count:3,
  });
  await new Promise(done=>setTimeout(done,10));
  expect(relay.roundReads).toEqual(["a|chat||recent:"]);
  deliver("page-1","b",[row("bad","Other host")]);
  deliver("page-1","a",[row("middle","Middle"),row("live","Live")],"recent:next");
  await new Promise(done=>setTimeout(done,10));
  expect(relay.roundReads[1]).toBe("a|chat||recent:next");
  deliver("page-2","a",[row("older","Live")]);
  await new Promise(done=>setTimeout(done,10));
  expect(store.activeTranscriptDisplay().rounds.map(r=>r.prompt)).toEqual(["Live","Middle","Live"]);
  const display=store.activeTranscriptDisplay();
  const last=display.items[display.roundDisplayIndices[2]];
  expect(last.kind==="entry" && last.entry.kind==="user" && last.roundIndex).toBe(2);
  expect(store.activeTranscript().lastSeq).toBe(1);
  const history=store.roundHistory;
  const [old,middle]=history.index();
  const read=history.expand(old);
  const reply={type:"session.rounds.result",sessionId:"chat",machineId:"a",sourceMachineId:"a",requestId:"page-3",
    roundId:"older",rounds:[],count:1,hasMore:false,
    events:[{seq:781,ts,event:{kind:"user_message",data:{text:"Live",fullText:"earlier instructions"}}},
      {seq:782,ts,event:{kind:"permission_request",data:{requestId:"old",tool:"bash",command:"test"}}},
      {seq:783,ts,event:{kind:"transcript_line",data:{text:"earlier payload"}}}]};
  relay.emit({...reply,sourceMachineId:"b",error:"Wrong host"});
  relay.emit(reply);
  await read;
  expect(history.details().get(old)?.error).toBe(undefined);
  expect(store.activeApprovals().length).toBe(0);
  const rawVisible=()=>history.details().get(old)?.items?.some(row=>row.kind==="entry" && row.entry.log?.body==="earlier payload");
  const sentVisible=()=>history.details().get(old)?.items?.some(row=>row.kind==="entry" && row.sent?.fullText==="earlier instructions");
  expect(rawVisible()).toBe(false);
  expect(sentVisible()).toBe(false);
  store.settings.update(p=>({...p,logLevel:"debug"}));
  expect(sentVisible()).toBe(true);
  expect(rawVisible()).toBe(false);
  store.settings.update(p=>({...p,logLevel:"trace"}));
  expect(rawVisible()).toBe(true);
  expect(sentVisible()).toBe(true);
  expect(relay.roundReads.length).toBe(3);
  expect(store.activeTranscript().lastSeq).toBe(1);
  const cycle=history.expand(middle);
  const page={...reply,roundId:"middle",requestId:"page-4"};
  relay.emit({...page,hasMore:true,cursor:"forward:"});
  await cycle;
  expect(history.details().get(middle)?.error).toContain("did not advance");
  const retry=history.expand(middle);
  store.draftMode.set(true);
  relay.emit({...page,requestId:"page-5"});
  await retry;
  expect(history.details().size).toBe(0);
  expect(store.activeTranscriptDisplay().rounds.map(r=>r.prompt)).toEqual(["Live"]);
});

test("older round index matches more than 32 identical prompts and keeps real older copies",async()=>{
  const {store,relay}=connectedStore();
  store.draftMode.set(false);
  const ts="2026-10-23T08:12:00Z";
  const frame=(seq:number)=>({seq,ts,event:{kind:"user_message",data:{text:"continue"}}});
  for(let seq=1;seq<=40;seq++){
    relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",...frame(seq)});
  }
  await new Promise(done=>setTimeout(done,10));
  const rounds=Array.from({length:43},(_,i)=>{
    const prompt=frame(i+100);
    return {id:"round-"+i,head:prompt,prompt,tail:prompt,startedAt:ts,endedAt:ts,toolCalls:0,complete:true,truncated:false};
  });
  relay.emit({type:"session.rounds.result",sessionId:"chat",machineId:"a",sourceMachineId:"a",
    requestId:"page-1",rounds,events:[],hasMore:false,count:rounds.length});
  await new Promise(done=>setTimeout(done,10));
  expect(store.activeTranscriptDisplay().rounds.length).toBe(43);
  expect(store.activeTranscriptDisplay().items.filter(item=>item.kind==="history" && item.part==="prompt")
    .map(item=>item.kind==="history" && item.preview.row.id)).toEqual(["round-0","round-1","round-2"]);
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",...frame(41),ts:"2026-10-23T08:14:00Z"});
  await new Promise(done=>setTimeout(done,30));
  expect(store.activeTranscriptDisplay().rounds.length).toBe(44);
  expect(store.activeTranscriptDisplay().rounds.at(-1)?.ts).toBe("2026-10-23T08:14:00Z");
  store.roundHistory.reload();
  // A shorter, partial index ends inside the live replay. Preserve the
  // genuinely older prompt, even though the matching tail has no dates.
  const undated=rounds.slice(0,4).map(row=>({...row,prompt:{...row.prompt,event:{
    kind:"user_message",data:{text:row.id==="round-0"?"Earlier":"continue",_historyUndated:true},
  }}}));
  relay.emit({type:"session.rounds.result",sessionId:"chat",machineId:"a",sourceMachineId:"a",
    requestId:"page-2",rounds:undated,events:[],hasMore:false,count:undated.length});
  await new Promise(done=>setTimeout(done,10));
  expect(store.activeTranscriptDisplay().rounds.length).toBe(42);
  expect(store.activeTranscriptDisplay().rounds[0].prompt).toBe("Earlier");
});

test("older round index restarts from the newest page after a rewind and discards stale work",async()=>{
  const {store,relay}=connectedStore();
  store.draftMode.set(false);
  const tick=()=>new Promise(done=>setTimeout(done,10));
  await tick();
  const ts="2026-10-23T08:12:00Z";
  const head={seq:10,ts,event:{kind:"user_message",data:{text:"Original"}}};
  const row={id:"turn",head,prompt:head,tail:head,startedAt:ts,endedAt:ts,toolCalls:1,complete:true,truncated:false};
  const page={type:"session.rounds.result",sessionId:"chat",machineId:"a",sourceMachineId:"a",rounds:[row],
    events:[],hasMore:false,count:1};
  relay.emit({...page,requestId:"page-1",hasMore:true,cursor:"recent:older"});
  await tick();
  const history=store.roundHistory;
  expect(history.reading()).toBe(true);
  const pending=history.expand(history.index()[0]);
  relay.emit({...page,requestId:"page-2",rounds:[],error:"round index changed; reload the index"});
  await tick();
  expect(history.reading()).toBe(true);
  expect(relay.roundReads[3]).toBe("a|chat||recent:");
  relay.emit({...page,requestId:"page-4",rounds:[{...row,revision:"rewound"}]});
  relay.emit({...page,requestId:"page-3",roundId:"turn",events:[head]});
  await pending;
  await tick();
  expect(history.index()[0]?.row.revision).toBe("rewound");
  expect(history.reading()).toBe(false);
  expect(history.details().size).toBe(0);
  history.reload();
  expect(history.reading()).toBe(true);
  store.draftMode.set(true);
  await tick();
  expect(history.reading()).toBe(false);
});

test("older round index indicates background reading on the closed Summary toggle",async()=>{
  const app=await open("./RoundHistory.fixture.tsx",{platform:"windows",width:900,height:650});
  await app.waitFor("id:history-toggle-old");
  await app.press("id:hold-read");
  expect(app.layout("id:summary-toggle-reading")).not.toBeNull();
  expect(app.accessibility("id:summary-toggle-btn")?.label).toBe("Show the chat summary (reading history…)");
  await app.press("id:finish-read");
  await app.waitFor("id:history-toggle-old");
  expect(app.layout("id:summary-toggle-reading")).toBeNull();
  expect(app.accessibility("id:summary-toggle-btn")?.label).toBe("Show the chat summary");
});

test("older round index pins the response control and keeps one active dot through a long answer",async()=>{
  const app=await open("./RoundHistory.fixture.tsx",{platform:"windows",width:900,height:650});
  await app.waitFor("id:history-toggle-old");
  await app.press("id:long-history");
  await app.waitUntil(()=>app.texts().some(t=>t.includes("Paragraph 79")));
  await app.scroll("id:transcript-list",650);
  const list=app.layout("id:transcript-list")!;
  const header=app.layout("id:pinned-history-toggle-old");
  expect(header).not.toBeNull();
  expect(header!.y-list.y).toBe(20);
  expect(app.layout("id:round-mark-0")?.width).toBe(8);
  expect(app.layout("id:round-mark-1")).toBeNull();
  await app.press("id:pinned-history-toggle-old");
  await app.waitFor("id:history-retry-old");
  expect(app.layout("id:history-retry-old")!.y).toBeGreaterThan(header!.y);
  await app.press("id:history-retry-old");
  await app.waitFor("id:tool-toggle-tc-20");
  await app.press("id:tool-toggle-tc-20");
  await app.waitFor("text:nothing to commit");
});

test("older round index retains successful edit warnings without live file actions",async()=>{
  const app=await open("./RoundHistory.fixture.tsx",{platform:"windows",width:1000,height:1060});
  await app.waitFor("id:history-toggle-old");
  await app.press("id:edit-record");
  await app.press("id:history-toggle-old");
  await app.waitFor("id:tool-toggle-tc-20");
  await app.press("id:tool-toggle-tc-20");
  expect(app.texts()).toContain("Edited with warnings");
  expect(app.layout("id:tool-review-tc-20")).toBeNull();
  expect(app.layout("id:tool-open-file-tc-20")).toBeNull();
});

test("older round index splits a Codex batch into read-only steps with independent results",async()=>{
  const app=await open("./RoundHistory.fixture.tsx",{platform:"windows",width:1000,height:1060});
  await app.waitFor("id:history-toggle-old");
  await app.press("id:batch");
  await app.press("id:history-toggle-old");
  await app.waitFor("id:tool-run-toggle-tc-20");
  await app.press("id:tool-run-toggle-tc-20");
  expect(app.layout("id:command-preview-tc-20-0")).toBeNull();
  await app.press("id:tool-toggle-tc-20-0");
  expect(app.texts()).toContain("* feature");
  expect(app.texts()).not.toContain("v1.2");
  await app.press("id:tool-toggle-tc-20-1");
  expect(app.texts()).toContain("v1.2");
  await app.press("id:history-toggle-old");
  expect(app.texts()).not.toContain("* feature");
  await app.press("id:history-toggle-old");
  expect(app.texts()).toContain("* feature");
});

test("older round index shows the answer, retries a failed read and pairs tools across pages",async()=>{
  const app=await open("./RoundHistory.fixture.tsx",{platform:"windows",width:1000,height:840});
  await app.waitFor("text:The working tree is clean.");
  expect(app.layout("id:copy-fence-0")).not.toBeNull();
  await app.press("id:history-toggle-old");
  await app.waitFor("id:history-retry-old");
  await app.press("id:history-retry-old");
  await app.waitFor("id:tool-toggle-tc-20");
  await app.press("id:tool-toggle-tc-20");
  await app.waitFor("text:nothing to commit");
  expect(app.texts()).toContain("The working tree is clean.");
  await app.press("id:detail");
  await app.press("text:full input sent to the model");
  expect(app.texts()).toContain("Use git. Check the working tree");
  await app.press("id:detail");
  expect(app.texts()).not.toContain("Use git. Check the working tree");
  expect(app.layout("id:copy-fence-0")).not.toBeNull();
  await app.press("id:history-toggle-old");
  expect(app.texts()).not.toContain("nothing to commit");
});

test("workspace plugins count upgrades on the selected machine and open its catalog",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.press("id:fixture-catalog");
  await app.press("id:machine-switcher-btn");
  await app.waitFor("id:plugin-update-badge");
  await app.press("id:switcher-plugins-item");
  await app.waitFor("id:update-demo.paint");
  await app.press("id:workspace-dialog-close");
  await app.press("id:machine-switcher-btn");
  await app.press("id:switcher-machine-west");
  await app.press("id:machine-switcher-btn");
  expect(app.layout("id:plugin-update-badge")).toBeNull();
});

test("workspace machine switcher describes the selected host and drops stale names on an empty roster",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1100,height:820});
  const trigger="id:machine-switcher-btn";
  expect(app.accessibility(trigger)?.description).toBe("North - east");
  await app.press(trigger);
  expect(app.accessibility("id:switcher-machine-west")?.label).toBe("show west");
  expect(app.accessibility("id:switcher-machine-west")?.description).toContain("online");
  await app.press("id:switcher-machine-west");
  await app.hover(trigger);
  await app.waitFor("text:North - west");
  await app.press("id:fixture-empty");
  expect(app.accessibility(trigger)?.description).toBe("North");
  await app.press("id:fixture-local");
  expect(app.accessibility(trigger)?.description).toBe("Local (this machine)");
});

test("workspace machine switcher marks the bound computer and treats cached liveness as unknown",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.press("id:fixture-outage");
  await app.press("id:machine-switcher-btn");
  const row=app.accessibility("id:switcher-machine-west")!;
  expect(row.description).toContain("You can watch here, but not type");
  expect(row.description).toContain("liveness unknown");
  expect(row.description).toContain("cached");
  await app.press("id:switcher-machine-west");
  expect(app.accessibility("id:machine-switcher-btn")?.description).toBe("North - west (this machine)");
});

test("workspace machine settings follow the switcher even when the local engine is offline",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1100,height:820});
  await app.press("id:machine-switcher-btn");
  await app.press("id:switcher-machine-west");
  await app.press("id:nav-machine-settings-btn");
  expect(app.texts()).toContain("west · Machine settings");
  expect(app.layout("id:machine-nav-daemon")).toBeNull();
  await app.press("id:machine-settings-close-btn");
  expect(app.layout("id:machine-settings-header")).toBeNull();
  await app.press("id:nav-archived-btn");
  expect(app.layout("id:workspace-page-archived")).not.toBeNull();
  await app.press("id:nav-archived-btn");
  expect(app.layout("id:workspace-page-archived")).toBeNull();
  await app.press("id:fixture-empty");
  expect(app.enabled("id:nav-machine-settings-btn")).toBe(false);
  await app.press("id:fixture-local");
  expect(app.enabled("id:nav-machine-settings-btn")).toBe(false);
  expect(app.enabled("id:nav-archived-btn")).toBe(false);
  expect(app.enabled("id:sidebar-search-page-btn")).toBe(false);
  await app.press("id:machine-switcher-btn");
  expect(app.enabled("id:switcher-plugins-item")).toBe(false);
});

test("workspace New chat targets a real machine before any folders exist and keeps the workspace after switching",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:980,height:700});
  await app.press("id:new-chat-btn");
  expect(app.texts()).toContain("draft:studio:relay:east");
  await app.press("id:machine-switcher-btn");
  await app.press("id:switcher-machine-west");
  await app.press("id:new-chat-btn");
  expect(app.texts()).toContain("draft:studio:relay:west");
  await app.press("id:fixture-local");
  await app.press("id:rail-workspace-studio");
  await app.press("id:new-chat-btn");
  expect(app.texts()).toContain("draft:studio:relay:west");
});

test("workspace New chat recalls its machine when the roster arrives late, isolated by account",()=>{
  const {store}=connectedStore();
  store.relayAccountId.set("one");
  const hosts=[...store.remoteMachines(),{machineId:"b",name:"Beta",online:true,capabilities:[]}];
  store.remoteMachines.set(hosts);
  store.switchWorkspace("all","studio");
  store.selectSidebarMachine("b");
  store.switchWorkspace("local");
  store.remoteMachines.set([]);
  store.switchWorkspace("all","studio");
  expect(store.sidebarMachine()).toBe(undefined);
  expect(store.draftMode()).toBe(false);
  store.remoteMachines.set(hosts);
  expect(store.sidebarMachine()?.machineId).toBe("b");
  store.relayAccountId.set("two");
  store.switchWorkspace("all","studio");
  expect(store.sidebarMachine()?.machineId).toBe("a");
});

test("workspace New chat refuses an empty roster",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:980,height:700});
  await app.press("id:fixture-empty");
  expect(app.enabled("id:new-chat-btn")).toBe(false);
  expect(app.texts()).toContain("No machines yet");
  expect(app.texts().join(" ")).not.toContain("draft:studio:");
});

test("workspace New chat can draft offline but never on another workspace's machine",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:980,height:700});
  await app.press("id:fixture-scope");
  await app.press("id:machine-switcher-btn");
  expect(app.layout("id:switcher-machine-east")).toBeNull();
  await app.press("id:switcher-machine-west");
  await app.press("id:new-chat-btn");
  expect(app.texts()).toContain("draft:studio:relay:west");
});

test("workspace switcher creates a named workspace, keeps errors editable and opens invite settings",async()=>{
  const app=await open("./NewWorkspace.fixture.tsx",{platform:"windows",width:1060,height:880});
  await app.press("id:machine-switcher-btn");
  await app.press("id:switcher-new-workspace");
  await app.type("id:new-workspace-name","Taken");
  await app.press("id:new-workspace-create");
  await app.waitUntil(()=>app.texts().includes("Name in use"));
  await app.press("id:new-workspace-cancel");
  await app.press("id:machine-switcher-btn");
  await app.press("id:switcher-new-workspace");
  await app.type("id:new-workspace-name","  New Studio  ");
  await app.press("id:new-workspace-create");
  await app.waitUntil(()=>!app.layout("id:new-workspace-name"));
  expect(app.texts()).toContain("Taken|New Studio");
  await app.press("id:rail-workspace-two");
  await app.press("id:machine-switcher-btn");
  expect(app.texts()).toContain("New Studio");
  await app.press("id:switcher-invite");
  await app.waitFor("id:invite-create");
});

test("workspace creation in another account cannot be blocked or completed by a stale request",async()=>{
  const {store,relay}=connectedStore();
  const finish:((raw:string)=>void)[]=[];
  Object.assign(relay,{
    createOrgWorkspace:()=>new Promise<string>(resolve=>finish.push(resolve)),
    orgTree:async()=>JSON.stringify({workspaces:[]}),
  });
  store.relayUrl.set("https://one.invalid");
  const old=store.createWorkspace("Old");
  relay.emit({type:"nsh.relay.state",state:"disconnected"});
  store.relayUrl.set("https://two.invalid");
  store.relayState.set("connected");
  expect(store.workspaceRequest()).toBe(false);
  const next=store.createWorkspace("Next");
  finish[0](JSON.stringify({workspaceId:"old"}));
  await old;
  expect(store.workspaceRequest()).toBe(true);
  finish[1](JSON.stringify({workspaceId:"next"}));
  await next;
  expect(store.workspaceRequest()).toBe(false);
});

test("relay outage shows the host, cached roster age, reachability and retry",async()=>{
  const app=await open("./Workspace.fixture.tsx",{platform:"windows",width:1000,height:900});
  await app.press("id:outage");
  expect(app.texts()).toContain("Relay network disconnected — workspace.invalid");
  expect(app.texts()).toContain("This machine's daemon is not reachable either.");
  await app.press("id:relay-retry");
  await app.waitUntil(()=>!app.layout("id:relay-offline"));
  await app.press("id:outage");
  expect(app.texts()).toContain("Showing machines and sessions as of just now");
});

test("relay privacy saves before reconnect, reattaches after inventory and preserves the workspace and draft",async()=>{
  const {store,relay,roster,calls}=connectedStore();
  const account={accountId:"one",relayUrl:"https://work.invalid",userId:"me",displayName:"Alice",signedOut:false,hasSecretKey:true};
  const workspace={workspaceId:"studio",name:"North",role:"owner" as const,projects:[]};
  Object.assign(relay,{
    setRelayOnly:(id:string,url:string,user:string,on:boolean)=>calls.push([id,url,user,on].join(" ")),
    connectAccount:async()=>{
      calls.push("dial");
      return JSON.stringify({...account,machines:store.remoteMachines()});
    },
    orgTree:async()=>JSON.stringify({workspaces:[workspace]}),
    machineAccess:async()=>JSON.stringify([{machineId:"a",permission:"write"}]),
  });
  store.relayAccountId.set(account.accountId);
  store.relayUrl.set(account.relayUrl);
  store.relayAccounts.set([account]);
  store.shared.workspaces.set([workspace]);
  store.shared.selected.set("studio");
  store.selectSession("chat");
  store.composerDraft.set("Held here");
  calls.length=0;
  await store.saveRelayOnly(account,true);
  expect(calls).toEqual(["one https://work.invalid me true","dial"]);
  roster();
  roster();
  expect(calls.filter(c=>c==="relay:attach").length).toBe(1);
  expect(store.shared.selected()).toBe("studio");
  expect(store.composerDraft()).toBe("Held here");
  await store.saveRelayOnly(store.privacyAccount()!,false);
  expect(calls.filter(c=>c==="dial").length).toBe(1);
});

test("relay outage keeps the selected workspace read-only, local mode hides it, and retry restores access",async()=>{
  const {store,relay}=connectedStore();
  const workspace={workspaceId:"studio",name:"North",role:"owner" as const,projects:[]};
  const accounts:string[]=[];
  Object.assign(relay,{
    connectAccount:async(account:string)=>{
      accounts.push(account);
      if (accounts.length===1) throw Error("Offline");
      return JSON.stringify({accountId:account,relayUrl:"https://work.invalid",machines:store.remoteMachines()});
    },
    orgTree:async()=>JSON.stringify({workspaces:[workspace]}),
    machineAccess:async()=>JSON.stringify([{machineId:"a",permission:"write"}]),
  });
  store.relayAccountId.set("one");
  store.relayUrl.set("https://work.invalid");
  store.relayAccounts.set([{accountId:"one",relayUrl:"https://work.invalid",userId:"me",displayName:"Alice",signedOut:false,hasSecretKey:true}]);
  store.shared.workspaces.set([workspace]);
  store.shared.selected.set("studio");
  relay.emit({type:"nsh.relay.state",state:"disconnected"});
  expect(store.shared.selected()).toBe("studio");
  expect(store.shared.writableMachine("a")).toBe(false);
  expect(store.outage.visible()).toBe(true);
  store.switchWorkspace("local");
  expect(store.outage.visible()).toBe(false);
  store.switchWorkspace("all","studio");
  const retry=store.outage.retry();
  expect(store.relayReconnecting()).toBe(true);
  await retry;
  expect(store.relayReconnecting()).toBe(false);
  expect(store.shared.selected()).toBe("studio");
  expect(store.outage.visible()).toBe(true);
  await store.outage.retry();
  expect(accounts).toEqual(["one","one"]);
  expect(store.outage.visible()).toBe(false);
  expect(store.shared.selected()).toBe("studio");
  expect(store.shared.writableMachine("a")).toBe(true);
});

test("relay outage keeps retry available after incomplete recovery and ignores intentional disconnect",async()=>{
  const {store,relay}=connectedStore();
  Object.assign(relay,{
    connectAccount:async()=>JSON.stringify({accountId:"one",relayUrl:"https://work.invalid",machines:store.remoteMachines()}),
    orgTree:async()=>{throw Error("Workspace offline");},
    machineAccess:async()=>JSON.stringify([{machineId:"a",permission:"write"}]),
    disconnect:async()=>{},
  });
  store.relayAccountId.set("one");
  store.relayUrl.set("https://work.invalid");
  store.relayAccounts.set([{accountId:"one",relayUrl:"https://work.invalid",userId:"me",displayName:"Alice",signedOut:false,hasSecretKey:true}]);
  store.shared.selected.set("studio");
  relay.emit({type:"nsh.relay.state",state:"disconnected"});
  await store.outage.retry();
  expect(store.outage.visible()).toBe(true);
  expect(store.shared.writableMachine("a")).toBe(false);
  expect(store.relayError()?.includes("Workspace offline")).toBe(true);
  await store.disconnectRelay();
  relay.emit({type:"nsh.relay.state",state:"disconnected"});
  store.switchWorkspace("a");
  expect(store.outage.visible()).toBe(false);
});

test("worktree header uses the selected checkout and shows a refused discard",async()=>{
  const app=await open("./SessionViews.fixture.tsx",{platform:"windows",width:1100,height:740});
  await app.press("id:diff-demo");
  await app.wait(100);
  expect(app.texts()).toContain("branch feature/topic");
  await app.press("id:tree-merge");
  expect(app.texts()).toContain("merge:tree");
  await app.press("id:tree-review");
  expect(app.texts()).toContain("review:tree");
  await app.press("id:tree-discard");
  await app.wait(70);
  expect(app.texts().join()).toContain("Stop the running chat first.");
  await app.press("id:diff-removed");
  expect(app.layout("id:tree-merge")).toBeNull();
});

test("window chrome leaves room to drag in a narrow chat and keeps caption controls on screen",async()=>{
  const app=await open("./SessionViews.fixture.tsx",{platform:"windows",width:380,height:700});
  await app.press("id:diff-demo");
  await app.wait(100);
  const close=app.layout("id:window-close-btn")!;
  expect(close.x+close.width).toBe(380);
  expect(app.layout("id:session-drag")!.width>=56).toBe(true);
  await app.hover("id:window-maximize-btn");
  await app.wait(550);
  expect(app.texts()).toContain("Maximize");
  const preview=await open("./Preview.fixture.tsx",{platform:"windows",width:640,height:700});
  await preview.press("id:open-md");
  const offset=preview.layout("id:workspace-reference-column")!.x;
  await preview.setViewport(offset+320,700);
  expect(preview.layout("id:workspace-reference-column")!.width).toBe(320);
  expect(preview.layout("id:reference-drag")!.width>=56).toBe(true);
  const end=preview.layout("id:window-close-btn")!;
  expect(end.x+end.width).toBe(offset+320);
});

test("window chrome sidebar lockup keeps the brand proportions beside the chat toggle",async()=>{
  const app=await open("./DraftHeader.fixture.tsx",{platform:"windows",width:1000,height:720});
  const logo=app.layout("id:kax-logo")!;
  expect(logo.height).toBe(20);
  expect(Math.abs(logo.width/20-1182.78/195.96)<0.05).toBe(true);
  expect(logo.x>=app.layout("id:sidebar-collapse-btn")!.x+24).toBe(true);
});

test("slash surfaces open the worktree review and session diff, preserving an unavailable command",async()=>{
  const app=await open("./SessionViews.fixture.tsx",{platform:"windows",width:900,height:850});
  await app.press("id:diff-demo");
  await app.waitFor("id:tree-review");
  await app.paste("id:composer-input",{text:"/review"});
  await app.press("id:send-btn");
  expect(app.texts()).toContain("review:tree");
  expect(app.value("id:composer-input")).toBe("");
  await app.paste("id:composer-input",{text:"/diff"});
  await app.press("id:send-btn");
  expect(app.texts().some(t=>t.startsWith("No file status for this worktree"))).toBe(true);
  await app.press("id:view-chat");
  await app.press("id:diff-removed");
  await app.paste("id:composer-input",{text:"/diff"});
  expect(app.texts()).toContain("/diff is not available here.");
  await app.press("id:send-btn");
  expect(app.value("id:composer-input")).toBe("/diff");
});

test("slash surfaces open machine sharing in the selected workspace",async()=>{
  const app=await open("./SessionViews.fixture.tsx",{platform:"windows",width:1080,height:900});
  await app.press("id:diff-demo");
  await app.paste("id:composer-input",{text:"/share"});
  await app.press("id:send-btn");
  expect(app.value("id:composer-input")).toBe("/share");
  expect(app.texts()).toContain("/share is not available here.");
  await app.press("id:shared-context");
  await app.press("id:send-btn");
  expect(app.texts()).toContain("Reconnect to view machines.");
  expect(app.texts()).toContain("North");
});

test("worktree header folds actions into More in a narrow session",async()=>{
  const app=await open("./SessionViews.fixture.tsx",{platform:"windows",width:710,height:820});
  await app.press("id:diff-demo");
  await app.wait(100);
  expect(app.layout("id:tree-merge")).toBeNull();
  await app.press("id:session-header-more");
  await app.press("id:tree-menu-review");
  expect(app.texts()).toContain("review:tree");
});

test("worktree header settles a discard after leaving the chat and keeps the refusal on its own checkout",()=>{
  const {store,relay,roster}=connectedStore();
  let attempt=0;
  Object.assign(relay,{listWorktrees(){},worktreeAction(){return "req-"+(++attempt);}});
  const projectId="alpha";
  const vcs={kind:"git",refKind:"branch",capabilities:{isolation:"worktree",merge:true}};
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[
    {machineId:"a",name:"A",path:"/repo",projectId,vcs},
  ]});
  store.draftMode.set(false);
  const worktrees=["first","second"].map(worktreeId=>({
    worktreeId,projectId,path:"/"+worktreeId,ref:worktreeId,isPrimary:false,status:{state:"clean",changedFiles:0},
  }));
  const tree=store.headerTree;
  const select=(worktreeId:string)=>{
    roster({projectId,worktreeId});
    relay.emit({type:"worktree.list.result",sourceMachineId:"a",projectId,worktrees});
  };
  const discard=()=>tree.actions().find(row=>row.action==="discard")!.run();
  const refuse=(sourceMachineId:string,requestId:string)=>relay.emit({sourceMachineId,type:"session.event",
    sessionId:"vcs",requestId,event:{kind:"error",data:{message:"Dirty checkout"}}});
  select("first");
  discard();
  select("second");
  discard();
  refuse("b","req-1");
  select("first");
  expect(tree.busy()).toBe(true);
  select("second");
  refuse("a","req-1");
  expect(tree.error()).toBe("");
  expect(tree.busy()).toBe(true);
  select("first");
  expect(tree.busy()).toBe(false);
  expect(tree.error()).toContain("Dirty checkout");
  store.settings.update(s=>({...s,locale:"zh-CN"}));
  expect(tree.actions().map(row=>row.label)).toEqual(["合并","丢弃","打开评审"]);
  expect(tree.error()).toContain("未能移除工作树");
  relay.emit({sourceMachineId:"a",type:"session.event",sessionId:"vcs",event:{kind:"error",data:{message:"Review failed"}}});
  expect(tree.error()).toContain("Review failed");
  tree.dismiss();
  expect(tree.error()).toContain("Dirty checkout");
  tree.dismiss();
  expect(tree.error()).toBe("");
  relay.emit({type:"worktree.lifecycle",change:"removed",sourceMachineId:"a",worktree:worktrees[1],requestId:"req-2"});
  select("second");
  expect(tree.busy()).toBe(false);
  expect(tree.error()).toBe("");
});

test("worktree header rejects a sibling machine, a stale selection, read-only changes and primary discard",async()=>{
  const {store,relay,roster,calls}=connectedStore();
  Object.assign(relay,{
    listWorktrees(machine:string,project:string){calls.push(machine+":"+project);},
    worktreeAction(machine:string,id:string,action:string){calls.push(machine+":"+id+":"+action);return "";},
  });
  const projectId="alpha";
  const worktreeId="tree";
  const vcs={kind:"git",refKind:"branch",capabilities:{isolation:"worktree",merge:false}};
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[
    {machineId:"a",name:"A",path:"/repo",projectId,vcs},
  ]});
  store.draftMode.set(false);
  const inventory=(sourceMachineId:string)=>relay.emit({sourceMachineId,type:"worktree.list.result",projectId,worktrees:[
    {worktreeId,projectId,path:"/repo",ref:"main",isPrimary:true,status:{state:"clean",changedFiles:0}},
  ]});
  const tree=store.headerTree;
  inventory("b");
  expect(tree.actions().length).toBe(0);
  expect(tree.paths("a",projectId)).toEqual([]);
  inventory("a");
  roster({projectId,worktreeId});
  expect(tree.paths("a",projectId)).toEqual(["/repo"]);
  expect(tree.paths("b",projectId)).toEqual([]);
  expect(tree.relayRows("a",projectId)[0]?.ref).toBe("main");
  expect(tree.relayRows("a","different")).toEqual([]);
  expect(tree.actions().map(a=>a.label)).toEqual(["Open Review"]);
  const review=tree.actions()[0];
  store.shared.permissions.set({a:"read"});
  review.run();
  expect(calls).toEqual(["a:alpha"]);
  store.shared.permissions.set({a:"write"});
  review.run();
  expect(calls).toEqual(["a:alpha","a:tree:review"]);
  store.selectedSessionId.set("different");
  expect(tree.actions()).toEqual([]);
  expect(tree.paths("a",projectId)).toEqual(["/repo"]);
  review.run();
  expect(calls.length).toBe(2);
  store.remoteMachines.set([]);
  inventory("a");
  expect(tree.paths("a",projectId)).toEqual([]);
});

test("same sidebar row returns from a draft to the previous terminal or chat and keeps unsent text",async()=>{
  const app=await open("./SessionViews.fixture.tsx",{platform:"windows",width:1300,height:800});
  await app.press("id:term-demo");
  await app.press("id:sidebar");
  await app.press("id:view-terminal");
  await app.waitFor("id:agent-terminal");
  await app.press("id:session-row-fixture");
  expect(app.layout("id:agent-terminal")).not.toBeNull();
  expect(app.texts()).toContain("Attachments: 1");
  await app.press("id:new-chat-btn");
  await app.paste("id:draft-prompt-input",{text:"Hold this question"});
  await app.press("id:session-row-fixture");
  await app.waitFor("id:agent-terminal");
  expect(app.layout("id:draft-prompt-input")).toBeNull();
  await app.press("id:view-chat");
  await app.press("id:new-chat-btn");
  expect(app.value("id:draft-prompt-input")).toBe("Hold this question");
  await app.press("id:session-row-fixture");
  await app.waitFor("id:transcript-list");
  expect(app.layout("id:agent-terminal")).toBeNull();
  expect(app.texts()).toContain("Attachments: 3");
});

test("agent terminal mounts without a composer and detaches on return to chat",async()=>{
  const app=await open("./SessionViews.fixture.tsx",{platform:"windows",width:960,height:740});
  await app.press("id:term-demo");
  await app.press("id:view-terminal");
  await app.waitFor("id:agent-terminal");
  await app.waitUntil(()=>app.texts().includes("Attached") && !app.texts().includes("Waiting for the terminal…"));
  expect(app.layout("id:transcript-list")).toBeNull();
  await app.press("id:view-chat");
  await app.waitFor("id:transcript-list");
  expect(app.texts()).toContain("Detached");
});

test("agent terminal rebinds once and only when the machine advertises the adapter",()=>{
  const {store,roster,relay,calls}=connectedStore();
  store.draftMode.set(false);
  const view=store.sessionView;
  roster({status:"running",mode:"sdk"});
  view.open("terminal");
  expect(view.kind()).toBe("chat");
  store.remoteMachines.set([{machineId:"a",name:"Alpha",online:true,capabilities:["codex"],adapters:[{vendor:"codex",mode:"pty"}]}]);
  view.open("terminal");
  view.open("terminal");
  expect(view.kind()).toBe("terminal");
  expect(calls).toEqual(["relay:a:chat:enter:"]);
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:1,event:{kind:"error",data:{message:"Agent busy"}}});
  expect(view.terminal.error()).toBe("Agent busy");
  relay.emit({type:"turn",sourceMachineId:"a",sessionId:"chat",
    holder:{userId:"other",name:"Taylor"},expiresAt:new Date(Date.now()+60000).toISOString()});
  view.open("chat");
  view.open("terminal");
  expect(calls.length).toBe(1);
  view.open("chat");
  roster({status:"running",mode:"sdk",state:"occupied"});
  view.open("terminal");
  expect(view.kind()).toBe("chat");
  expect(calls.length).toBe(1);
});

test("agent terminal isolates output, resyncs after one gap and blocks observer input and resize",()=>{
  const {store,roster,relay,calls}=connectedStore();
  store.draftMode.set(false);
  roster({status:"running",mode:"pty"});
  const view=store.sessionView;
  view.open("terminal");
  const screen:string[]=[];
  const term=view.terminal;
  const close=term.mount({write:text=>screen.push(text),reset:()=>screen.push("reset")});
  const frame=(seq:number,snapshot=false,sourceMachineId="a")=>relay.emit({
    type:snapshot?"pty.snapshot":"pty.output",sourceMachineId,sessionId:"chat",seq,
    dataB64:btoa(String(seq)),cols:80,rows:24,truncated:false,
  });
  frame(1,true,"b");
  frame(2);
  frame(3,true);
  roster({status:"running",mode:"pty",name:"Another title"});
  frame(4);
  frame(4);
  frame(6);
  frame(7);
  expect(screen).toEqual(["reset","3","4"]);
  expect(calls).toEqual(["relay:a:chat:attach:","relay:a:chat:attach:"]);
  frame(8,true);
  term.input("a".repeat(80000));
  expect(calls.length).toBe(5);
  expect(calls.slice(2).every(c=>c.startsWith("relay:a:chat:input:") && c.length<65536)).toBe(true);
  relay.emit({type:"presence",sourceMachineId:"a",sessionId:"chat",viewers:[{userId:"me",role:"observer"}]});
  term.input("x");
  term.resize(100,45);
  close();
  frame(9);
  expect(screen).toEqual(["reset","3","4","reset","8"]);
  expect(calls.slice(5)).toEqual(["relay:a:chat:detach:"]);
});

test("agent terminal clears stale output and asks for a new snapshot on reconnect",()=>{
  const {store,roster,relay,calls}=connectedStore();
  store.draftMode.set(false);
  roster({status:"running",mode:"pty"});
  const view=store.sessionView;
  view.open("terminal");
  let screen="";
  const close=view.terminal.mount({write:text=>{screen+=text;},reset:()=>{screen="";}});
  view.terminal.resize(123,45);
  relay.emit({type:"pty.snapshot",sessionId:"chat",sourceMachineId:"a",cols:80,rows:24,
    seq:-1,truncated:false,dataB64:btoa("connected")});
  expect(screen).toBe("connected");
  expect(calls[1]).toBe("relay:a:chat:resize:[123,45]");
  store.relayState.set("disconnected");
  expect(screen).toBe("");
  store.relayState.set("connected");
  view.terminal.input("x");
  expect(calls).toEqual(["relay:a:chat:attach:","relay:a:chat:resize:[123,45]","relay:a:chat:attach:"]);
  close();
});

test("session diff stays in the pane, distinguishes missing status and clean, and survives worktree loss",async()=>{
  const app=await open("./SessionViews.fixture.tsx",{platform:"windows",width:960,height:940});
  expect(app.layout("id:view-diff")).toBeNull();
  await app.press("id:diff-demo");
  await app.press("id:view-diff");
  expect(app.layout("id:transcript-list")).toBeNull();
  expect(app.texts().some(t=>t.startsWith("No file status for this worktree"))).toBe(true);
  await app.press("id:diff-clean");
  expect(app.texts()).toContain("No changes - worktree is clean.");
  await app.press("id:diff-files");
  expect(app.texts()).toContain("!");
  expect(app.texts()).toContain("src/index.ts");
  await app.press("id:diff-removed");
  expect(app.texts()).toContain("No diff for this session.");
  await app.press("id:view-chat");
  expect(app.layout("id:view-diff")).toBeNull();
  expect(!!app.layout("id:transcript-list")).toBe(true);
});

test("session diff isolates matching worktree IDs on two hosts and drops disconnected status",()=>{
  const {store,relay,roster}=connectedStore();
  store.draftMode.set(false);
  roster({worktreeId:"tree",projectId:"alpha"});
  const report=(sourceMachineId:string,path:string)=>relay.emit({type:"worktree.status",sourceMachineId,
    worktreeId:"tree",status:{state:"dirty",changedFiles:1},files:[{path,status:"added"}]});
  report("a","correct");
  report("b","other");
  expect(store.sessionView.files()?.[0].path).toBe("correct");
  relay.emit({type:"worktree.lifecycle",sourceMachineId:"a",change:"removed",worktree:{worktreeId:"tree"}});
  expect(store.sessionView.files()).toBeUndefined();
  report("a","new");
  expect(store.sessionView.files()?.[0].path).toBe("new");
  store.relayState.set("disconnected");
  expect(store.sessionView.files()).toBeUndefined();
});

test("keyboard lease counts down on screen and offers a non-destructive way out of handoff",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:960,height:940,clock:{}});
  await app.press("id:keyboard-demo");
  expect(app.texts()).toContain("Taylor holds the keyboard");
  expect(app.texts()).toContain("- 2m left");
  await app.wait(3000);
  expect(app.texts()).toContain("- 59s left");
  await app.press("id:keyboard-action");
  expect(app.texts()).toContain("Take the keyboard from Taylor?");
  await app.press("id:keyboard-leave");
  expect(app.layout("id:keyboard-confirm")).toBeNull();
});

test("keyboard lease requires a viewer and accepts an unchanged response as the end of a request",()=>{
  const {store,roster,relay,calls}=connectedStore();
  store.draftMode.set(false);
  relay.relayUserId="";
  roster({status:"running"});
  store.settings.set({...store.settings(),turnLockExperiment:true});
  const lease=store.keyboard;
  lease.request();
  expect(calls).toEqual([]);
  relay.relayUserId="me";
  const turn=(sourceMachineId="a")=>relay.emit({type:"turn",sourceMachineId,sessionId:"chat",
    holder:null,expiresAt:null});
  turn();
  lease.request();
  turn("b");
  expect(!!lease.pending()).toBe(true);
  turn();
  expect(lease.pending()).toBe("");
  lease.request();
  expect(calls).toEqual(["relay:a:chat:acquire","relay:a:chat:acquire"]);
  turn();
});

test("keyboard lease protects a new holder, disallows observer acquisition but permits release",()=>{
  const {store,roster,relay,calls}=connectedStore();
  store.draftMode.set(false);
  roster({status:"running"});
  const lease=store.keyboard;
  const turn=(userId:string,sourceMachineId="a")=>relay.emit({type:"turn",sourceMachineId,sessionId:"chat",
    holder:userId?{userId,name:userId}:null,expiresAt:new Date(Date.now()+60000).toISOString()});
  turn("Avery");
  expect(lease.visible()).toBe(false);
  store.settings.set({...store.settings(),turnLockExperiment:true});
  expect(lease.visible()).toBe(true);
  turn("me","b");
  expect(lease.turn()?.holder?.name).toBe("Avery");
  lease.request();
  expect(calls).toEqual([]);
  expect(lease.confirming()).toBe(true);
  turn("Sam");
  lease.confirm();
  expect(calls).toEqual([]);
  lease.request();
  lease.confirm();
  expect(calls).toEqual(["relay:a:chat:confirm"]);
  turn("me");
  relay.emit({type:"presence",sourceMachineId:"a",sessionId:"chat",viewers:[{userId:"me",role:"observer"}]});
  lease.request();
  expect(calls[1]).toBe("relay:a:chat:release");
  turn("");
  lease.request();
  expect(calls.length).toBe(2);
  store.relayState.set("disconnected");
  expect(lease.turn()).toBeUndefined();
});

test("prompt assistance lets a user rewrite a draft, undo, and review before starting a chat",async()=>{
  const app=await open("./Assistance.fixture.tsx",{platform:"windows",width:920,height:800});
  await app.waitFor("id:enhance-prompt");
  await app.press("id:enhance-prompt");
  await app.waitFor("id:enhance-undo");
  expect(app.value("id:draft-prompt-input")).toBe("Improve the release notes");
  await app.press("id:enhance-undo");
  expect(app.value("id:draft-prompt-input")).toBe("Update the notes");
  await app.press("id:plan-review");
  await app.press("id:spawn-submit-btn");
  await app.waitFor("id:plan-approve");
  const controls=["draft-model-btn","draft-permission-btn","draft-project-btn","draft-attach-btn","spawn-submit-btn"];
  for(const id of controls) expect(app.enabled("id:"+id)).toBe(false);
  expect(app.texts()).toContain("Sent: ");
  await app.press("id:plan-cancel");
  for(const id of controls) expect(app.enabled("id:"+id)).toBe(true);
  await app.press("id:chat");
  await app.press("id:plan-review");
  await app.press("id:send-btn");
  await app.waitFor("id:plan-revise");
  expect(app.enabled("id:send-btn")).toBe(false);
  expect(app.enabled("id:composer-attach-btn")).toBe(false);
  await app.press("id:plan-revise");
  await app.type("id:plan-feedback","Run tests");
  await app.press("id:plan-revise-submit");
  await app.waitUntil(()=>app.texts().includes("Check the tests first."));
  await app.press("id:plan-approve");
  expect(app.texts()).toContain("Sent: Check the app\n\nApproved plan (revision 2):\nCheck the tests first.");
});

test("prompt assistance keeps dirty settings across an external update",async()=>{
  const app=await open("./Assistance.fixture.tsx",{platform:"windows",width:920,height:800});
  await app.press("id:settings");
  await app.waitFor("id:prompt-instruction");
  await app.type("id:prompt-instruction"," locally");
  const saved=app.value("id:prompt-instruction");
  await app.press("id:prompt-save");
  await app.waitUntil(()=>app.texts().includes("Saved."));
  expect(app.value("id:prompt-instruction")).toBe(saved);
  await app.type("id:prompt-instruction"," draft");
  const dirty=app.value("id:prompt-instruction");
  await app.press("id:external");
  expect(app.value("id:prompt-instruction")).toBe(dirty);
  expect(app.texts()).toContain("Reload");
});

test("prompt assistance scopes settings and rewrites to the owner and preserves newer typing",()=>{
  const {store,relay,assistance,calls}=connectedStore();
  const a=store.assistance;
  store.draftMode.set(false);
  const route={origin:"relay" as const,machineId:"a"};
  a.read(route);
  const info={type:"machine.promptEnhancement.result",machineId:"a",ready:true,version:"v1",
    planReview:true,settings:{enabled:true,vendor:"claude"},requestId:assistance.at(-1)!.requestId};
  relay.emit({...info,sourceMachineId:"b"});
  expect(a.snapshot(route)).toBeUndefined();
  relay.emit({...info,sourceMachineId:"a"});
  store.composerDraft.set("First");
  a.enhance();
  const result={type:"prompt.enhance.result",machineId:"a",outcome:"ok",text:"Better",sourceMachineId:"a"};
  const first=assistance.at(-1)!;
  expect(first.draft).toBe("First");
  store.composerDraft.set("Second");
  expect(assistance.at(-1)!.cancel).toBe(first.requestId);
  relay.emit({...result,requestId:first.requestId});
  expect(store.composerDraft()).toBe("Second");
  a.enhance();
  relay.emit({...result,requestId:assistance.at(-1)!.requestId});
  expect(store.composerDraft()).toBe("Better");
  a.undo();
  expect(store.composerDraft()).toBe("Second");
  a.toggle();
  store.selectedSessionId.set(null);
  expect(a.armed()).toBe(false);
  expect(calls).toEqual([]);
});

test("prompt assistance cancels on the original machine and rejects a stale or truncated plan",()=>{
  const {store,relay,assistance}=connectedStore();
  store.draftMode.set(false);
  store.composerDraft.set("Review the report");
  const a=store.assistance;
  const info={type:"machine.promptEnhancement.result",machineId:"a",ready:true,version:"v1",
    planReview:true,settings:{enabled:true,vendor:"claude"},sourceMachineId:"a"};
  relay.emit(info);
  a.enhance();
  const id=assistance.at(-1)!.requestId;
  a.cancel();
  expect(assistance.at(-1)!.cancel).toBe(id);
  const result={type:"prompt.enhance.result",sourceMachineId:"a",machineId:"a",outcome:"ok",vendor:"claude",text:"Replaced"};
  relay.emit({...result,requestId:id});
  expect(store.composerDraft()).toBe("Review the report");
  a.toggle();
  a.intercept();
  relay.emit({...result,requestId:assistance.at(-1)!.requestId,purpose:"plan",truncated:true});
  expect(a.review()).toBeNull();
  expect(a.retry()).not.toBeNull();
  relay.emit({...info,requestId:assistance.at(-1)!.requestId});
  a.intercept();
  relay.emit({...result,requestId:assistance.at(-1)!.requestId,purpose:"plan"});
  expect(a.review()?.plan).toBe("Replaced");
  relay.emit({...info,version:"v2"});
  const sent:string[]=[];
  a.approve(text=>sent.push(text));
  expect(sent).toEqual([]);
});

test("prompt assistance requires a complete reviewed plan and dispatches the latest approval once",()=>{
  const {store,relay,assistance}=connectedStore();
  store.draftMode.set(false);
  const a=store.assistance;
  const route={origin:"relay" as const,machineId:"a"};
  a.read(route);
  const info={type:"machine.promptEnhancement.result",machineId:"a",ready:true,version:"v1",
    planReview:true,settings:{enabled:true,vendor:"claude"},sourceMachineId:"a"};
  relay.emit({...info,requestId:assistance.at(-1)!.requestId});
  store.composerDraft.set("Check the app");
  a.toggle();
  expect(a.intercept()).toBe(true);
  const first=assistance.at(-1)!;
  expect(first.purpose).toBe("plan");
  const ok={type:"prompt.enhance.result",sourceMachineId:"a",machineId:"a",outcome:"ok",purpose:"plan",vendor:"claude"};
  relay.emit({...ok,requestId:first.requestId,text:"First plan"});
  a.revise("Add tests");
  expect(assistance.at(-1)!.draft).toContain("Requested revision:\nAdd tests");
  relay.emit({...ok,requestId:assistance.at(-1)!.requestId,text:"Test it"});
  const sent:string[]=[];
  a.approve(text=>sent.push(text));
  a.approve(text=>sent.push(text));
  expect(sent).toEqual(["Check the app\n\nApproved plan (revision 2):\nTest it"]);
});

test("bulk done and the project sidebar resolve a local checkout only for a unique workspace binding",()=>{
  const {store,roster}=connectedStore();
  const createdAt="2020-01-01";
  store.shared.workspaces.set([{workspaceId:"w",name:"Studio",role:"owner",projects:["a","b"].map(id=>({
    projectId:id,workspaceId:"w",name:id,createdAt,checkouts:[
      {checkoutId:id,projectId:id,machineId:id,path:"/repo",createdAt,daemonProjectId:id},
    ],
  }))}]);
  store.shared.selected.set("w");
  store.relayUrl.set("https://example.com/");
  store.settings.set({...store.settings(),hideProjectsWithoutLocalFolder:true});
  store.remoteMachines.update(ms=>[...ms,{...ms[0],machineId:"b"}]);
  const names=()=>sessionList(store,{}).groups.map(g=>g.label);
  expect(names()).toEqual(["a","b"]);
  const binding={machineId:"a",relayUrl:"https://example.com",workspaceId:"w"};
  store.daemonInfo.set({bindings:[binding]});
  expect(names()).toEqual(["a"]);
  store.selectedSessionId.set(null);
  roster({state:"dead",modifiedAt:createdAt});
  store.filing.open();
  store.filing.days.set(7);
  expect(store.filing.preview().length).toBe(1);
  store.daemonInfo.set({bindings:[{...binding,machineId:"b"}]});
  expect(store.filing.preview().length).toBe(0);
  store.settings.set({...store.settings(),pinnedSessions:[JSON.stringify(["a","chat"])]});
  expect(names()).toEqual(["b"]);
  expect(sessionList(store,{}).pinned.map(s=>s.sessionId)).toEqual(["chat"]);
  store.daemonInfo.set({bindings:[binding,{...binding,machineId:"b"}]});
  expect(names()).toEqual(["a","b"]);
});

test("sidebar mentions count only this reader, cap at nine and clear after a reply",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  await app.press("id:ask-local");
  expect(app.texts()).toContain("9+");
  await app.hover("id:session-mentions-test-0");
  await app.waitUntil(()=>app.texts().includes("12 unanswered mentions"));
  const menu=app.layout("id:session-menu-test-0")!;
  expect(app.layout("id:session-card-test-0")!.x).toBeGreaterThan(menu.x+menu.width);
  await app.press("id:answer-local");
  expect(app.layout("id:session-mentions-test-0")).toBeNull();
});

test("sidebar double-click renames the title but leaves the provider icon alone",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  const row="id:session-row-test-0";
  const rename="id:rename-input-test-0";
  for(let i=0;i<2;i++) await app.press(row,{position:{x:14,y:12}});
  expect(app.layout(rename)).toBeNull();
  await app.wait(550);
  for(let i=0;i<2;i++) await app.press(row,{position:{x:80,y:12}});
  expect(app.layout(rename)).not.toBeNull();
});

test("local sidebar shortcut opens the root of a multi-folder project directly",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  await app.press("id:session-row-test-0");
  await app.press("id:group-new-chat-"+JSON.stringify(["local","test"]));
  expect(app.texts()).toContain("local local local /repo");
  expect(app.texts()).toContain("New chat");
});

test("workspace sidebar shortcut follows the selected host without a binding",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  await app.press("id:switch-team");
  await app.press("id:select-beta");
  await app.press("id:group-new-chat-"+JSON.stringify(["shared","team","demo"]));
  expect(app.texts()).toContain("Beta relay Beta /demo");
});

test("workspace sidebar shortcut targets this computer while browsing a different machine",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  await app.press("id:switch-team");
  await app.press("id:browse-beta");
  await app.press("id:group-new-chat-"+JSON.stringify(["shared","team","demo"]));
  expect(app.texts()).toContain("Beta relay Alpha /demo");
});

test("workspace sidebar shortcut opens folder settings when only the other machine has a checkout",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  await app.press("id:remote-only");
  await app.press("id:browse-beta");
  expect(app.texts()).toContain("No local folder");
  await app.press("id:group-new-chat-"+JSON.stringify(["shared","team","demo"]));
  expect(app.texts()).toContain("Folders");
});

test("sidebar cards count all chats but a folded heading counts only sessions it would reveal",async()=>{
  const app=await open("./View.fixture.tsx",{platform:"windows",width:1100,height:920});
  const heading="id:project-header-"+JSON.stringify(["m","one"]);
  await app.press(heading);
  expect(app.accessibility(heading)?.expanded).toBe(false);
  expect(app.accessibility(heading)?.name).toContain("11");
  await app.hover(heading);
  expect(app.texts()).toContain("12 sessions");
});

test("sidebar keeps each project's fold when the sidebar remounts",async()=>{
  const app=await open("./View.fixture.tsx",{platform:"windows",width:1100,height:920});
  const heading="id:project-header-"+JSON.stringify(["m","one"]);
  const other="id:project-header-"+JSON.stringify(["b","three"]);
  for(const expanded of [false,true]){
    await app.press(heading);
    await app.setViewport(640,920);
    expect(app.layout(heading)).toBeNull();
    await app.setViewport(1100,920);
    expect(app.accessibility(heading)?.expanded).toBe(expanded);
    expect(app.accessibility(other)?.expanded).toBe(true);
  }
});

test("sidebar cards keep project paths and pin hints reachable from the heading",async()=>{
  const app=await open("./View.fixture.tsx",{platform:"windows",width:1100,height:920});
  const key=JSON.stringify(["m","one"]);
  await app.hover("id:project-header-"+key);
  await app.hover("id:project-pin-"+key);
  await app.waitFor("text:Pin project");
  await app.hover("id:project-path-"+key+"-1");
  await app.waitUntil(()=>app.texts().filter(t=>t==="/code/Server").length===2);
  await app.press("id:project-pin-"+key);
  await app.hover("id:project-header-"+key);
  await app.hover("id:project-pin-"+key);
  await app.waitFor("text:Unpin project");
});

for (const key of ["right","tab","escape"]) test("sidebar cards route project heading focus with "+key,async()=>{
  const app=await open("./View.fixture.tsx",{platform:"windows",width:1100,height:920});
  const id=JSON.stringify(["m","one"]);
  const pin="id:project-pin-"+id;
  const heading="id:project-header-"+id;
  for (let i=0;i<12 && !app.layout(pin);i++) await app.keyboard.press("tab");
  expect(app.layout(pin)).toBeTruthy();
  await app.keyboard.press(key==="escape"?"right":key);
  if (key==="escape") {
    await app.keyboard.press("escape");
    await app.waitUntil(()=>!app.layout(pin));
    await app.keyboard.press("tab");
  }
  if (key!=="right") {
    await app.waitUntil(()=>!app.layout(pin));
    await app.keyboard.press("enter");
    await app.waitFor("text:Pin project");
  } else {
    await app.keyboard.press("enter");
    await app.hover(heading);
    await app.waitUntil(()=>app.accessibility(pin)?.name==="Unpin project");
  }
  expect(app.accessibility(heading)?.expanded).toBe(true);
});

test("sidebar cards open on keyboard focus and return Escape to the focused row",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:970,height:820});
  // Skip the fixture's catalog controls and focus the session row.
  for (let i=0;i<7 && !app.layout("id:session-card-fixture");i++) await app.keyboard.press("tab");
  expect(app.layout("id:session-card-fixture")).toBeTruthy();
  await app.hover("id:session-menu-fixture");
  await app.wait(260);
  expect(app.layout("id:session-card-fixture")).toBeTruthy();
  await app.keyboard.press("right");
  await app.hover("id:zh");
  await app.wait(300);
  await app.keyboard.press("enter");
  await app.wait(60);
  expect(app.layout("id:session-card-fixture")).toBeTruthy();
  await app.keyboard.press("escape");
  expect(app.layout("id:session-card-fixture")).toBeNull();
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.press("id:session-menu-fixture");
  expect(app.texts()).toContain("Unpin");
});

test("sidebar cards leave room for the provider and unavailable Archive explanations",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:970,height:820});
  await app.hover("id:session-provider-fixture");
  await app.waitFor("id:provider-hint-fixture");
  expect(app.layout("id:session-card-fixture")).toBeNull();
  await app.hover("id:session-row-fixture");
  expect(app.layout("id:session-card-fixture")).toBeTruthy();
  await app.hover("id:session-archive-fixture");
  await app.wait(300);
  expect(app.layout("id:session-card-fixture")).toBeNull();
  expect(app.accessibility("id:session-archive-fixture")?.description).toBe("Chat not available in this workspace.");
  expect(app.accessibility("id:session-archive-fixture")?.disabled).toBe(true);
  await app.press("id:session-menu-fixture");
  await app.hover("id:archive-session-fixture");
  await app.waitUntil(()=>app.texts().includes("Chat not available in this workspace."));
  expect(app.accessibility("id:archive-session-fixture")?.disabled).toBe(true);
  await app.hover("id:session-menu-fixture");
  await app.keyboard.press("home");
  await app.waitFor("id:rename-reason-fixture");
  await app.keyboard.press("enter");
  expect(app.layout("id:rename-input-fixture")).toBeNull();
  expect(app.layout("id:rename-session-fixture")).toBeTruthy();
  expect(app.accessibility("id:rename-session-fixture")?.description).toBe("Chat not available in this workspace.");
});

test("sidebar cards dismiss immediately on leaving a preview or travelling away from the row",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820,clock:{}});
  const card="id:session-card-test-0";
  await app.hover("id:session-row-test-0");
  await app.wait(50);
  await app.hover(card);
  await app.hover("id:session-row-test-0");
  expect(app.layout(card)).not.toBeNull();
  await app.hover(card);
  await app.hover("id:blank-chat");
  expect(app.layout(card)).toBeNull();
  await app.hover("id:session-row-test-0");
  await app.wait(50);
  expect(app.layout(card)).not.toBeNull();
  await app.hover("id:blank-chat");
  expect(app.layout(card)).toBeNull();
});

test("sidebar cards yield to row actions without blocking travel to the preview",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  const card="id:session-card-test-0";
  await app.hover("id:session-menu-test-0");
  expect(app.layout(card)).toBeNull();
  await app.wait(260);
  expect(app.layout(card)).toBeNull();
  await app.hover("id:session-row-test-0");
  expect(app.layout(card)).toBeTruthy();
  await app.hover("id:session-pin-test-0");
  await app.hover(card);
  await app.wait(260);
  expect(app.layout(card)).toBeTruthy();
  await app.hover("id:session-row-test-0");
  await app.hover("id:session-archive-test-0");
  await app.wait(260);
  expect(app.layout(card)).toBeNull();
});

test("sidebar cards stay reachable diagonally across another title but yield when the pointer rests",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820,clock:{}});
  await app.press("id:ask-local");
  const from="id:session-row-test-1", across="id:session-mentions-test-0";
  const card="id:session-card-test-1", next="id:session-card-test-0";
  await app.hover(from);
  await app.wait(50);
  expect(app.layout(across)!.y).toBeGreaterThan(app.layout(from)!.y);
  await app.hover(across);
  expect(app.layout(card)).toBeTruthy();
  expect(app.layout(next)).toBeNull();
  await app.hover(card);
  await app.wait(350);
  expect(app.layout(card)).toBeTruthy();
  await app.hover(from);
  await app.hover(across);
  await app.wait(350);
  expect(app.layout(card)).toBeNull();
  expect(app.layout(next)).toBeTruthy();
});

test("sidebar cards pause after a title click and reopen immediately on a new visit",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820,clock:{}});
  const key=JSON.stringify(["local","test"]);
  for(const [title,card] of [
    ["id:session-row-test-1","id:session-card-test-1"],
    ["id:project-header-"+key,"id:project-card-edit-"+key],
  ]){
    await app.hover(title);
    expect(app.layout(card)).toBeTruthy();
    await app.press(title);
    await app.wait(900);
    expect(app.layout(card)).toBeNull();
    await app.wait(150);
    expect(app.layout(card)).toBeTruthy();
    await app.press(title);
    await app.hover("id:blank-chat");
    await app.hover(title);
    expect(app.layout(card)).toBeTruthy();
  }
});

test("sidebar cards stay open for pointer travel and close when another row takes over",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  await app.hover("id:session-row-test-0");
  await app.hover("id:session-card-test-0");
  await app.wait(260);
  expect(app.layout("id:session-card-test-0")).toBeTruthy();
  await app.hover("id:session-row-test-1");
  expect(app.layout("id:session-card-test-0")).toBeNull();
  expect(app.layout("id:session-card-test-1")).toBeTruthy();
  await app.keyboard.press("escape");
  expect(app.layout("id:session-card-test-1")).toBeNull();
  await app.hover("id:session-row-test-0");
  await app.press("id:session-menu-test-1");
  expect(app.layout("id:session-card-test-0")).toBeNull();
  expect(app.layout("id:session-card-test-1")).toBeNull();
});

test("sidebar cards reconnect the named checkout, refresh the health mark and open settings",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  const key=JSON.stringify(["shared","team","demo"]);
  await app.press("id:switch-team");
  expect(app.texts()).toContain("offline");
  await app.hover("id:project-header-"+key);
  await app.hover("id:project-recover-Alpha-checkout");
  await app.wait(260);
  await app.press("id:project-recover-Alpha-checkout");
  expect(app.texts()).toContain("sign in");
  expect(app.texts()).toContain("Sign in");
  await app.press("id:project-recover-Beta-checkout");
  expect(app.texts().includes("sign in")).toBe(false);
  await app.hover("id:group-new-chat-"+key);
  await app.press("id:project-card-edit-"+key);
  expect(app.texts()).toContain("General");
});

test("sidebar actions distinguish broken checkouts and open the selected host's permissions",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  await app.press("id:switch-team");
  await app.press("id:project-menu-"+JSON.stringify(["shared","team","demo"]));
  expect(app.texts()).toContain("Reconnect · Alpha");
  expect(app.texts()).toContain("Sign in · Beta");
  await app.press("id:project-permissions-Beta");
  expect(app.texts()).toContain("Beta permissions");
});

test("sidebar actions isolate project health and permissions across same-id machines",()=>{
  const {store,relay,calls}=connectedStore();
  store.remoteMachines.update(ms=>[...ms,{...ms[0],machineId:"b",name:"Beta"}]);
  const project={machineId:"a",projectId:"alpha",path:"/repo",name:"Alpha",health:"unreachable"};
  const result=(sourceMachineId:string,projects:object[])=>relay.emit({type:"project.list.result",sourceMachineId,projects});
  const health=(sourceMachineId:string,value:string)=>relay.emit({type:"project.lifecycle",change:"health",
    sourceMachineId,project:{...project,health:value}});
  result("b",[{...project,name:"Injected"}]);
  expect(store.projects()[0].name).toBe("Alpha");
  health("b","unauthenticated");
  expect(store.projects()[0].health).toBeUndefined();
  health("a","unreachable");
  expect(store.projects()[0].health).toBe("unreachable");
  store.reconnectProject({...store.projects()[0],path:"/repo/"});
  expect(calls).toEqual(["relay:reconnect:a:alpha"]);
  health("a","ok");
  expect(store.projects()[0].health).toBe("ok");
  store.selectedSessionId.set(null);
  store.settings.set({...store.settings(),machineSessionViews:{a:{sort:"activity",window:"7d",groupBy:"project",pageSize:10}}});
  const group=sessionList(store,{}).groups[0];
  expect(group.sessions.length).toBe(0);
  expect(group.sessionCount).toBe(1);
});

test("archived session pinning stays in the archive until restored",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:1050,height:800});
  await app.press("id:seed-archive");
  await app.hover("id:session-row-test-2");
  await app.press("id:session-menu-test-2");
  expect(app.texts()).not.toContain("New chat in folder");
  await app.press("id:session-menu-pin-test-2");
  expect(app.layout("id:session-row-test-2")!.x).toBeGreaterThan(300);
  await app.hover("id:session-row-test-2");
  await app.press("id:session-menu-test-2");
  expect(app.texts()).toContain("Unpin");
  await app.press("id:unarchive-session-test-2");
  await app.waitUntil(()=>app.layout("id:session-row-test-2")!.x<300);
  await app.hover("id:session-row-test-2");
  await app.press("id:session-menu-test-2");
  expect(app.texts()).toContain("Unpin");
});

test("sidebar archive footer opens the archived chats and disappears on restoring the last one",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:1050,height:800});
  const footer="id:archive-count";
  expect(app.layout(footer)).toBeNull();
  await app.hover("id:session-row-test-0");
  await app.press("id:session-archive-test-0");
  await app.waitFor(footer);
  expect(app.texts()).toContain("1 archived");
  expect(app.texts()).not.toContain("1");
  await app.press(footer);
  await app.waitUntil(()=>(app.layout("id:session-row-test-0")?.x??0)>300);
  await app.hover("id:session-row-test-0");
  await app.press("id:session-archive-test-0");
  await app.waitUntil(()=>app.layout(footer)===null);
  expect(app.texts().join(" ")).toContain("Nothing archived yet.");
});

test("archived page explains unfiling, restores from the menu, and opens an archived chat",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:1050,height:800});
  await app.press("id:seed-archive");
  expect(app.texts()).toContain("3 archived");
  expect(app.texts().join(" ")).toContain("Sending a message in it moves it back to the chat list.");
  expect(app.layout("id:session-row-test-2")!.y).toBeLessThan(app.layout("id:session-row-test-0")!.y);
  await app.hover("id:session-row-test-2");
  await app.press("id:session-menu-test-2");
  await app.press("id:unarchive-session-test-2");
  await app.waitUntil(()=>app.layout("id:session-row-test-2")!.x<300);
  await app.press("id:session-row-test-0");
  expect(app.texts()).toContain("Selected test-0");
  expect(app.layout("id:session-row-test-0")).toBeNull();
});

test("archived page follows the machine filter despite another machine's selected chat",()=>{
  const {store,roster,local,summary}=connectedStore();
  store.daemonInfo.set({machineId:"desk"});
  roster({done:true});
  local.emit({type:"project.list.result",projects:[{machineId:"desk",projectId:"local",name:"Home",path:"/repo"}]});
  local.emit({type:"session.list.result",sessions:[{...summary,sessionId:"local-chat",machineId:"desk",done:true}]});
  store.selectedSessionId.set("chat");
  const ids=()=>store.archivedSessions().map(s=>s.sessionId);
  expect(ids()).toEqual(["local-chat"]);
  store.machineFilter.set("a");
  expect(ids()).toEqual(["chat"]);
  store.machineFilter.set("local");
  expect(ids()).toEqual(["local-chat"]);
  store.openWorkspacePage("archived");
  store.switchWorkspace("a");
  expect(store.activeWorkspacePage()).toBe("archived");
  expect(ids()).toEqual(["chat"]);
  store.remoteMachines.set([{machineId:"b",name:"Beta",online:false,capabilities:[]},
    {machineId:"c",name:"Charlie",online:true,capabilities:[]}]);
  expect(store.archiveMachine()?.machineId).toBe("c");
  expect(ids()).toEqual([]);
});

test("archived page hover action restores the last chat and shows the empty hint",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:1050,height:800});
  await app.press("id:seed-archive");
  for (const id of ["test-2","test-1","test-0"]) {
    await app.hover("id:session-row-"+id);
    await app.press("id:session-archive-"+id);
    await app.waitUntil(()=>(app.layout("id:session-row-"+id)?.x??301)<300);
  }
  expect(app.texts().join(" ")).toContain("Nothing archived yet.");
  expect(app.texts().join(" ").includes("Sending a message in it")).toBe(false);
});

test("the localized session menu closes only the view and leaves the agent running",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1050,height:920});
  await app.press("id:running-long");
  await app.press("id:session-header-more");
  expect(app.texts()).toContain("チャットを閉じる");
  expect(app.texts()).toContain("エージェントを停止");
  expect(app.texts()).toContain("チャットをアーカイブ");
  await app.press("id:session-close");
  await app.wait(80);
  expect(app.texts()).toContain("Home · fixture · alive");
  expect(app.layout("id:active-session-title")).toBeNull();
});

test("sidebar fallback titles do not pin a placeholder when a prompt arrives mid-focus",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1050,height:920,clock:{}});
  await app.press("id:late-title");
  await app.type("id:active-session-title"," ");
  expect(app.value("id:active-session-title")?.trim()).toBe("Untitled session");
  await app.wait(600);
  expect(app.value("id:active-session-title")).toBe("Delayed prompt");
  await app.type("id:composer-input","note");
  await app.wait(100);
  expect(app.value("id:active-session-title")).toBe("Delayed prompt");
  expect(app.texts().some(text=>text.startsWith("renamed:"))).toBe(false);
});

test("sidebar fallback titles keep the generated prompt out of the rename field",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  await app.press("id:blank-chat");
  await app.waitFor("text:Review the release notes");
  expect(app.texts()).toContain("Untitled session");
  await app.hover("id:session-row-test-0");
  await app.press("id:session-menu-test-0");
  await app.press("id:rename-session-test-0");
  expect(app.value("id:rename-input-test-0")).toBe("");
});

test("sidebar actions rename in place, cancel without saving, and keep named chats out of bulk review",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  const edit=async()=>{
    await app.hover("id:session-row-test-0");
    const status=app.layout("id:session-status-test-0")!;
    await app.press("id:session-menu-test-0");
    await app.press("id:rename-session-test-0");
    expect(app.value("id:rename-input-test-0")).toBe("Review the build");
    expect(app.layout("id:session-status-test-0")?.x).toBe(status.x);
  };
  await edit();
  const unpinned=app.layout("id:rename-input-test-0")!.x;
  await app.type("id:rename-input-test-0","Cancelled");
  await app.keyboard.press("escape");
  await app.wait(50);
  expect(app.texts()).toContain("Review the build");
  await app.keyboard.press("enter");
  await app.wait(50);
  expect(app.texts()).toContain("Selected test-0");
  await app.hover("id:session-row-test-0");
  await app.press("id:session-pin-test-0");
  await edit();
  expect(app.layout("id:rename-input-test-0")!.x).toBeGreaterThan(unpinned);
  await app.keyboard.press("mod+a");
  await app.type("id:rename-input-test-0","Release candidate");
  await app.keyboard.press("enter");
  await app.wait(50);
  expect(app.texts()).toContain("Release candidate");
  await app.press("id:projects-menu-btn");
  await app.press("id:chat-list-bulk-done");
  await app.press("id:bulk-days-30");
  expect(app.texts()).toContain("Mark 1 chat done");
});

test("bulk done shows the exact review list, resets on cancel and restores a local batch",async()=>{
  const app=await open("./Filing.fixture.tsx",{platform:"windows",width:970,height:820});
  const show=async()=>{
    await app.press("id:projects-menu-btn");
    await app.press("id:chat-list-bulk-done");
    expect(app.texts()).toContain("Choose 7 or 30 days to preview matching chats.");
  };
  await show();
  await app.press("id:bulk-days-7");
  expect(app.texts()).toContain("Mark 3 chats done");
  await app.press("id:bulk-done-cancel");
  await show();
  await app.press("id:bulk-days-30");
  expect(app.texts()).toContain("Mark 2 chats done");
  await app.press("id:bulk-done-confirm");
  await app.wait(50);
  expect(app.texts()).toContain("Marked 2 chats done.");
  expect(app.texts().includes("Review the build")).toBe(false);
  await app.press("id:bulk-done-undo");
  await app.wait(50);
  expect(app.texts()).toContain("Review the build");
});

test("bulk done uses confirmed machine-scoped changes and allows restoring live chats",()=>{
  const {store,calls,relay,roster,summary}=connectedStore();
  const chat=()=>store.sessions()[0];
  store.archiveSession(chat());
  expect(calls).toEqual([]);
  roster({state:"dead"});
  store.archiveSession(chat());
  expect(calls).toEqual(["relay:done:a:chat:true"]);
  expect(store.filteredSessions().length).toBe(1);
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",requestId:"file-1",seq:1,
    event:{kind:"error",data:{message:"refused"}}});
  expect(store.filing.error()).toBe("refused");
  store.renameSession(chat()," My chat ");
  expect(calls[1]).toBe("relay:name:a:chat:My chat");
  expect(chat().name).toBeUndefined();
  relay.emit({type:"session.lifecycle",change:"created",sourceMachineId:"a",sessionId:"chat",requestId:"name-2",
    summary:{...summary,name:"My chat",userNamed:true}});
  expect(chat().name).toBe("My chat");
  roster({done:true});
  relay.emit({type:"presence",sourceMachineId:"a",sessionId:"chat",viewers:[{userId:"me",role:"observer"}]});
  store.unarchiveSession(chat());
  expect(calls.length).toBe(2);
  relay.emit({type:"presence",sourceMachineId:"a",sessionId:"chat",viewers:[]});
  store.unarchiveSession(chat());
  expect(calls[2]).toBe("relay:done:a:chat:false");
});

test("bulk done forgets pending confirmations on workspace changes",async()=>{
  const {store,relay,summary,roster,calls}=connectedStore();
  const old={...summary,state:"dead",modifiedAt:"2020-01-01"};
  roster(old);
  store.selectedSessionId.set(null);
  const f=store.filing;
  f.open();
  f.days.set(7);
  f.confirm();
  expect(calls).toEqual(["relay:done:a:chat:true"]);
  store.machineFilter.set("local");
  await Promise.resolve();
  relay.emit({type:"session.lifecycle",sourceMachineId:"a",sessionId:"chat",change:"created",requestId:"file-1",
    summary:{...old,done:true}});
  expect(f.undoCount()).toBe(0);
  expect(f.outstanding()).toBe(false);
});

test("bulk done previews only eligible registered chats and undoes only acknowledged writes",()=>{
  const {store,calls,relay,summary}=connectedStore();
  const old={...summary,state:"dead",modifiedAt:"2020-01-01",name:"repo"};
  const rows=[old,...[{}, {name:"personal"}, {userNamed:true}, {state:"alive"}, {parentSessionId:"chat"},
    {done:true},{occupant:{}},{modifiedAt:"bad"},{cwd:"/private"},{name:"custom",userNamed:false,modifiedAt:"2019-01-01"},
    {modifiedAt:new Date(Date.now()-12*86400000).toISOString()}].map((s,i)=>({...old,sessionId:"s"+i,...s}))];
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:rows});
  const f=store.filing;
  f.open();
  const ids=()=>f.preview().map(s=>s.sessionId);
  expect(ids()).toEqual([]);
  f.days.set(7);
  expect(ids()).toEqual(["s9","s0","s10"]);
  f.days.set(30);
  expect(ids()).toEqual(["s9","s0"]);
  f.confirm();
  expect(calls).toEqual(["relay:done:a:s9:true","relay:done:a:s0:true"]);
  const ack={type:"session.lifecycle",sessionId:"s9",change:"created",requestId:"file-1",summary:{...rows[10],done:true}};
  relay.emit({...ack,sourceMachineId:"b"});
  expect(f.undoCount()).toBe(0);
  relay.emit({...ack,sourceMachineId:"a"});
  expect(f.undoCount()).toBe(1);
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"s0",requestId:"file-2",seq:1,
    event:{kind:"error",data:{message:"busy"}}});
  f.undo();
  expect(calls.slice(2)).toEqual(["relay:done:a:s9:false"]);
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"s9",requestId:"file-3",seq:1,
    event:{kind:"error",data:{message:"denied"}}});
  expect(f.undoCount()).toBe(1);
  f.undo();
  expect(calls.slice(3)).toEqual(["relay:done:a:s9:false"]);
  relay.emit({...ack,sourceMachineId:"a",requestId:"file-4",summary:rows[10]});
  expect(f.undoCount()).toBe(0);
});

test("tool images form one gallery after the turn and survive folded tools",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1040,height:1050,clock:{}});
  await app.press("id:images");
  expect(app.texts()).toContain("3 images");
  await app.press("id:later-text");
  await app.press("id:image-turn-tc-1-0");
  expect(app.texts()).toContain("1 of 3");
  await app.keyboard.press("left");
  expect(app.texts()).toContain("3 of 3");
  await app.wait(1600);
  expect(app.texts()).toContain("3 of 3");
  await app.keyboard.press("escape");
  expect(app.texts()).toContain("More details");
  await app.press("id:settle");
  expect(app.texts()).toContain("3 images");
});

test("native file actions announce a copied path and follow language changes during feedback and confirmation",async()=>{
  const app=await open("./FileActions.fixture.tsx",{platform:"windows",width:840,height:550,clock:{}});
  await app.hover("id:image-gallery-0");
  const copy="id:file-copy-gallery-0";
  await app.press(copy);
  await app.waitUntil(()=>app.clipboard()==="/work/sample.png");
  // A headless write reports requested, even when the test clipboard receives the path.
  expect(app.accessibility(copy)?.name).toBe("Copy requested");
  await app.keyboard.press("f7");
  expect(app.accessibility(copy)?.name).toBe("\u30b3\u30d4\u30fc\u3092\u8981\u6c42\u3057\u307e\u3057\u305f");
  await app.wait(1550);
  expect(app.accessibility(copy)?.name).toBe("\u30d1\u30b9\u3092\u30b3\u30d4\u30fc");
  await app.press("id:file-open-gallery-0");
  await app.wait(70);
  expect(app.texts()).toContain("sample.png \u3092\u5b9f\u884c\u3057\u307e\u3059\u304b\uff1f");
});

test("native file actions keep the open confirmation bound to the exact file and originating chat",async()=>{
  const app=await open("./FileActions.fixture.tsx",{platform:"windows",width:840,height:550,clock:{}});
  await app.wait(80);
  await app.hover("id:image-gallery-0");
  await app.press("id:file-open-gallery-0");
  await app.wait(70);
  expect(app.texts()).toContain("desk|chat|/work/sample.png|open|false");
  expect(app.texts()).toContain("Run sample.png?");
  await app.press("id:file-show-instead");
  await app.wait(70);
  expect(app.texts()).toContain("desk|chat|/work/sample.png|reveal|false");
  await app.press("id:file-open-gallery-0");
  await app.wait(70);
  await app.press("id:file-run");
  await app.wait(70);
  expect(app.texts()).toContain("desk|chat|/work/sample.png|open|true");
  expect(app.layout("id:file-open-gallery-1")).toBeNull();
  await app.press("id:file-open-gallery-0");
  await app.press("id:restart");
  await app.wait(90);
  expect(app.layout("id:file-run")).toBeNull();
  expect(app.enabled("id:file-copy-gallery-0")).toBe(true);
  await app.press("id:file-open-gallery-0");
  await app.press("id:other");
  await app.wait(90);
  expect(app.layout("id:file-run")).toBeNull();
  await app.press("id:relay");
  await app.hover("id:image-remote-0");
  expect(app.enabled("id:file-open-remote-0")).toBe(false);
  expect(app.enabled("id:file-reveal-remote-0")).toBe(false);
  expect(app.enabled("id:file-copy-remote-0")).toBe(true);
});

test("tool images keep documents as text and draw each staged or generated path once",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1040,height:1050});
  await app.press("id:gallery");
  await app.press("id:settle");
  await app.waitFor("id:image-content-turn-u-2-0");
  await app.waitFor("id:image-content-user-u-2-0");
  // Markdown paragraphs and file targets render as separate nodes.
  expect(app.texts()).toContain("Compare these");
  expect(app.texts().filter(text=>text==="/repo/.kax/attachments/notes.pdf").length).toBe(1);
  expect(app.texts()).toContain("1 image");
  expect(app.layout("id:image-content-user-u-2-0")!.height).toBeGreaterThan(50);
  expect(app.layout("id:image-user-u-2-1")).toBeNull();
  expect(app.layout("id:image-content-turn-u-2-0")!.height).toBeGreaterThan(50);
});

test("mentioned videos accept native Windows replies only from the requested relay machine and workspace",async()=>{
  let calls = 0;
  const probes = fileChecks(()=>"stat"+(++calls));
  const check = (context:string)=>probes.check("relay",context,"worker","D:/out/demo.mov");
  const first=check("workspace");
  const result={type:"fs.stat.result",machineId:"worker",requestId:"stat1",path:"D:\\out\\demo.mov",stat:{size:1,isDir:false}};
  probes.receive("relay",{...result,sourceMachineId:"wrong",stat:undefined});
  probes.receive("local",{...result,stat:undefined});
  probes.receive("relay",{...result,sourceMachineId:"worker"});
  expect(await first).toBe(true);
  expect(await check("workspace")).toBe(true);
  const next=check("another");
  probes.receive("relay",{...result,requestId:"stat2",sourceMachineId:"worker",stat:undefined,error:"missing"});
  expect(await next).toBe(undefined);
  expect(calls).toBe(2);
});

test("GIF playback pauses on a frame, seeks and changes loop mode without affecting still images",async()=>{
  const app=await open("./Gif.fixture.tsx",{platform:"windows",width:840,height:540});
  await app.waitUntil(()=>!!app.layout("id:gif-toggle-recordings-0"));
  expect(app.layout("id:gif-toggle-recordings-0")).not.toBeNull();
  expect(app.layout("id:gif-toggle-recordings-1")).toBeNull();
  expect(app.layout("id:image-recordings-0")!.height).toBe(app.layout("id:image-recordings-1")!.height);
  await app.hover("id:image-recordings-0");
  const toggle=()=>app.accessibility("id:gif-toggle-recordings-0")?.name;
  const position=()=>app.accessibility("id:gif-seek-recordings-0")?.children[0]?.name;
  if (toggle()==="Pause") await app.press("id:gif-toggle-recordings-0");
  expect(toggle()).toBe("Play");
  expect(app.layout("id:gif-controls-recordings-0")!.height).toBeLessThan(36);
  await app.press("id:gif-loop-recordings-0");
  expect(app.accessibility("id:gif-loop-recordings-0")?.checked).toBe("false");
  await app.keyboard.press("Tab");
  await app.keyboard.press("Tab");
  await app.keyboard.press("Tab");
  await app.keyboard.press("ArrowRight");
  expect(position()).toContain("Frame 2 of 3");
  await app.press("id:gif-toggle-recordings-0");
  await app.waitUntil(()=>toggle()==="Play");
  expect(position()).toContain("Frame 3 of 3");
  await app.press("id:gif-open-recordings-0");
  expect(app.texts()).toContain("animated.gif");
});

test("image viewer focuses Close, restores its opener, resets zoom on wrap and follows the UI language",async()=>{
  const app=await open("./Gif.fixture.tsx",{platform:"windows",width:840,height:540});
  await app.keyboard.press("shift+tab");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("still.gif");
  await app.keyboard.press("enter");
  expect(app.texts()).not.toContain("still.gif");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("still.gif");
  await app.press("id:lightbox-zoom");
  expect(app.accessibility("id:lightbox-zoom")?.name).toBe("Fit to window");
  await app.press("id:lightbox-next");
  expect(app.texts()).toContain("animated.gif");
  expect(app.accessibility("id:lightbox-zoom")?.name).toBe("Actual size");
  await app.keyboard.press("f7");
  expect(app.texts()).toContain("1/2");
  expect(app.accessibility("id:lightbox-close")?.name).toBe("\u9589\u3058\u308b");
  await app.keyboard.press("escape");
  expect(app.accessibility("id:image-recordings-1")?.name).toContain("\u62e1\u5927");
  await app.press("id:image-recordings-1");
  await app.press("id:lightbox-stage",{position:{x:12,y:18}});
  expect(app.layout("id:lightbox-close")).toBeNull();
});

test("Markdown pictures stay out of galleries across prose, links and code, and group inside quotes",()=>{
  const picture={type:"image" as const,src:"pic.png"};
  const lone={type:"paragraph" as const,content:[picture]};
  const {rows,blocks}=imageRows([
    lone,{type:"paragraph",content:[{type:"link",url:"https://example.invalid",content:[picture]}]},lone,
    {type:"paragraph",content:[{type:"text",text:"Caption"},picture]},lone,
    {type:"codeBlock",code:"![](other.png)"},lone,
    {type:"blockquote",children:[{type:"paragraph",content:[picture,{type:"break"},{type:"image",src:"next.png"}]},lone]},
  ]);
  expect(rows.length).toBe(1);
  expect(rows[0].map(image=>image.src)).toEqual(["pic.png","next.png","pic.png"]);
  expect(blocks.slice(0,-1).map(block=>block.type)).toEqual(["paragraph","paragraph","paragraph","paragraph","paragraph","codeBlock","paragraph"]);
});

test("mentioned videos omit embeds and try project roots after the cwd",()=>{
  const plan=planVideos({blocks:[
    {type:"paragraph",content:[{type:"text",text:"Saved out/demo.mp4 and out/other.mp4"}]},
    {type:"paragraph",content:[{type:"image",src:"./out/demo.mp4"}]},
  ]},"/repo",["/repo","/outside"]);
  const {shown}=allocateVideos(plan.videos,plan.embedded,v=>v.candidates[0],0);
  expect(shown.map(v=>v.absolute).join()).toBe("/repo/out/other.mp4");
  expect(plan.videos[0].candidates.join()).toBe("/repo/out/demo.mp4,/outside/out/demo.mp4");
});

test("mentioned videos confirm files, fold duplicate paths and expand after three real recordings",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1080,height:2100});
  await app.press("id:mentions");
  await app.waitUntil(()=>app.texts().includes("1 more video"));
  for (const name of ["a.mp4","b.mov","c.webm"])
    await app.waitFor("id:video-/repo/clips/"+name);
  for (const name of ["d.mp4","absent.mp4","skip.mp4"])
    expect(app.layout("id:video-/repo/clips/"+name)).toBeNull();
  await app.press("id:loop-video-/repo/clips/a.mp4");
  expect(app.layout("id:looping-/repo/clips/a.mp4")).not.toBeNull();
  await app.press("id:more-videos");
  await app.waitFor("id:video-/repo/clips/d.mp4");
  expect(app.layout("id:looping-/repo/clips/a.mp4")).not.toBeNull();
});

test("embedded media reads on the chat machine, retries the clip and leaves remote URLs unloaded",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1060,height:1250});
  await app.press("id:media");
  await app.wait(100);
  expect(app.texts().join()).toContain("did not answer in time");
  expect(app.texts()).toContain("Remote");
  await app.press("id:retry-video-out/my clip.mp4");
  await app.wait(120);
  expect(app.layout("id:video-out/my clip.mp4")!.height).toBeGreaterThan(150);
  await app.press("id:loop-video-out/my clip.mp4");
  expect(app.layout("id:looping-out/my clip.mp4")).not.toBeNull();
  await app.press("id:image-row-0-0");
  expect(app.texts()).toContain("Poster");
  expect(app.texts()).toContain("1 of 2");
  await app.keyboard.press("right");
  expect(app.texts()).toContain("Second");
  expect(app.texts()).toContain("2 of 2");
  await app.keyboard.press("escape");
  expect(app.layout("id:looping-out/my clip.mp4")).not.toBeNull();
  expect(app.layout("id:image-inline-.kax/attachments/sample.png-0")!.height).toBe(240);
  await app.press("id:image-inline-.kax/attachments/sample.png-0");
  expect(app.layout("id:lightbox-next")).toBeNull();
  await app.keyboard.press("escape");
  expect(app.layout("id:lightbox-close")).toBeNull();
});

test("reply fence ignores late success for older code and allows retry after clipboard rejection",async()=>{
  let code="first";
  const writes:((result:string)=>void)[]=[];
  const clip=fenceClipboard(()=>code,()=>new Promise(resolve=>writes.push(resolve)));
  const old=clip.copy();
  await clip.copy();
  expect(writes.length).toBe(1);
  code="second";
  expect(clip.state()).toBe(undefined);
  const current=clip.copy();
  writes[1]("failed");
  await current;
  writes[0]("written");
  await old;
  expect(clip.state()).toBe("failed");
  const retry=clip.copy();
  writes[2]("written");
  await retry;
  expect(clip.state()).toBe("copied");
});

test("reply fence copies one code block without its language or neighboring commands",async()=>{
  const app=await open("./Reply.fixture.tsx",{platform:"windows",width:1000,height:1200});
  await app.press("id:copy-fence-1");
  await app.waitUntil(()=>app.clipboard()==="pwd\npwd");
  expect(app.texts()).toContain("bash");
  expect(app.texts()).toContain("Copy requested");
  await app.press("id:finish");
  expect(app.texts()).toContain("Copy requested");
  expect(app.texts()).toContain("No commands");
});

test("reply command requires a settled single shell line and reattaches instead of replaying after reconnect",async()=>{
  const app=await open("./Reply.fixture.tsx",{platform:"windows",width:1000,height:1100});
  expect(app.texts()).not.toContain("Run");
  await app.press("id:finish");
  expect(app.texts().filter(t=>t==="Run")).toHaveLength(1);
  expect(app.texts()).toContain("No commands");
  await app.press("id:reply-run");
  expect(app.texts()).toContain("Check status");
  expect(app.enabled("id:reply-run")).toBe(false);
  await app.press("id:offline");
  expect(app.enabled("id:reply-check")).toBe(false);
  await app.press("id:online");
  await app.waitUntil(()=>app.texts().includes("run,attach"));
  await app.press("id:reply-output");
  expect(app.texts()).toContain("/repo✓");
  await app.press("id:reply-terminal");
  expect(app.layout("id:reply-pty")).not.toBeNull();
  await app.press("id:reply-close");
  await app.press("id:reply-stop");
  expect(app.texts()).toContain("Stopped");
  expect(app.texts()).toContain("run,attach,stop");
  expect(app.enabled("id:reply-run")).toBe(true);
  await app.press("id:observe");
  expect(app.layout("id:reply-run")).toBeNull();
});

test("home environment separates command feedback from failed machine checks and offers retry",async()=>{
  const app=await open("./Environment.fixture.tsx",{platform:"windows",width:1000,height:1250});
  await app.wait(100);
  await app.press("id:inspect-fail");
  await app.press("id:home-check-again-btn");
  await app.waitUntil(()=>app.texts().includes("Server inspection failed"));
  await app.press("id:env-copy-claude");
  await app.wait(50);
  expect(app.clipboardItem()?.text).toBe("claude auth login");
  expect(app.texts()).toContain("Copied");
  expect(app.texts()).toContain("Server inspection failed");
  await app.press("id:env-redetect-environment:read");
  await app.wait(100);
  expect(app.texts()).not.toContain("Server inspection failed");
  expect(app.texts()).toContain("example-model");
});

test("home environment retests only the failing agent and refreshes the configured runtime",async()=>{
  const app=await open("./Environment.fixture.tsx",{platform:"windows",width:1000,height:1250});
  await app.wait(100);
  expect(app.texts()).toContain("Service refused the test message");
  expect(app.layout("id:home-new-chat-btn")).toBeNull();
  await app.press("id:register");
  expect(app.texts()).toContain("Codex ready · 1 folder");
  expect(app.enabled("id:home-new-chat-btn")).toBe(true);
  expect(app.texts()).toContain("Invalid executable");
  await app.press("id:env-node");
  expect(app.texts()).toContain("node");
  await app.press("id:env-retest-codex");
  await app.wait(120);
  expect(app.texts()).toContain("home:codex:probe");
  expect(app.texts()).not.toContain("Service refused the test message");
  expect(app.texts()).toContain("Invalid executable");
  await app.press("id:repair");
  await app.press("id:home-check-again-btn");
  await app.wait(100);
  expect(app.texts()).not.toContain("Invalid executable");
});

test("home environment previews a key, handles a refused change, saves and undoes",async()=>{
  const app=await open("./Environment.fixture.tsx",{platform:"windows",width:1000,height:1100});
  await app.wait(80);
  await app.press("id:env-edit-unknown");
  expect(app.texts()).toContain("/repo/config.toml");
  expect(app.texts()).toContain("obsolete");
  expect(app.texts()).toContain("true");
  expect(app.texts()).toContain("removed");
  await app.press("id:env-cancel");
  expect(app.texts()).toContain("check");
  await app.press("id:env-edit-unknown");
  await app.press("id:env-confirm");
  expect(app.enabled("id:env-cancel")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(()=>app.texts().includes("The file changed"));
  await app.press("id:env-confirm");
  await app.waitUntil(()=>app.texts().includes("check,fix,fix,check"));
  expect(app.texts()).toContain("Backup: /repo/config.bak");
  await app.waitUntil(()=>app.texts().includes("Unable to refresh"));
  expect(app.texts()).toContain("example-model");
  expect(app.layout("id:env-edit-unknown")).toBeNull();
  await app.press("id:env-undo");
  await app.waitUntil(()=>app.texts().includes("check,fix,fix,check,undo,check"));
  expect(app.texts().join(" ")).toContain("Changes made to the rest of the file since were kept.");
  await app.press("id:disconnect");
  expect(app.texts()).not.toContain("Backup: /repo/config.bak");
});

test("home environment hides unavailable models, undoes and drops stale findings",async()=>{
  const app=await open("./Environment.fixture.tsx",{platform:"windows",width:1000,height:1100});
  await app.wait(80);
  await app.press("id:env-hide");
  expect(app.texts()).not.toContain("example-model");
  await app.press("id:env-unhide");
  expect(app.texts()).toContain("example-model");
  await app.press("id:disconnect");
  expect(app.texts()).not.toContain("example-model");
  expect(app.layout("id:home-auto-register-switch")).toBeNull();
  expect(app.layout("id:home-open-projects-btn")).toBeNull();
});

test("image pane distinguishes revised files and inline bytes and rejects stale accounts",()=>{
  const {store,roster}=connectedStore();
  store.draftMode.set(false);
  const owner=store.imageOwner();
  const first="data:image/png;base64,AAAA";
  const second="data:image/png;base64,AAAB";
  expect(store.openImage(owner,"out.png",first,"out.png")).toBe(true);
  store.openImage(owner,"out.png",second,"out.png");
  store.openImage(owner,"out.png",first);
  store.openImage(owner,"out.png",second);
  store.openImage(owner,"out.png",first,"/repo/out.png");
  expect(store.referenceState().tabs.length).toBe(4);
  expect(store.activeReferenceTab()?.id).toBe("image-1");
  roster({cwd:"/elsewhere"});
  expect(store.imageOwner()).toBe(owner);
  store.relayAccountId.set("different");
  expect(store.openImage(owner,"out.png",first)).toBe(false);
  expect(store.referenceState().tabs.length).toBe(0);
});

test("image pane opens the selected lightbox image, toggles zoom and closes",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1040,height:1050});
  await app.press("id:images");
  await app.press("id:tool-run-toggle-tc-1");
  await app.press("id:tool-toggle-tc-3");
  await app.press("id:image-tc-3-0");
  await app.keyboard.press("right");
  await app.press("id:lightbox-open-tab");
  expect(app.texts()).toContain("mcp__browser__capture #2");
  expect(app.texts()).not.toContain("2 of 2");
  expect(app.texts()).toContain("Actual size");
  await app.press("id:image-pane-picture");
  expect(app.texts()).toContain("Fit to window");
  await app.press("id:image-pane-zoom");
  expect(app.texts()).toContain("Actual size");
  await app.press("id:ref-close-image-1");
  expect(app.layout("id:workspace-reference-column")).toBeNull();
});

test("image reference tabs distinguish equal filenames and disable attachment outside the chat pane",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1280,height:950});
  await app.press("id:two-pictures");
  expect(app.texts()).toContain("before");
  expect(app.texts()).toContain("after");
  await app.press("id:ref-tab-image-1");
  expect(app.texts()).toContain("/repo/before/preview.png");
  await app.rightClick("id:image-pane-picture");
  expect(app.menu()?.find(item=>item.label==="Add to chat")?.disabled).toBe(true);
  await app.chooseMenuItem("Open in new tab");
  expect(app.layout("id:ref-tab-image-3")).toBeNull();
  expect(app.texts()).toContain("/repo/before/preview.png");
});

test("image menu attaches only the displayed image to the unsent chat and offers local reveal only for files",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1040,height:1100});
  await app.press("id:images");
  await app.press("id:tool-run-toggle-tc-1");
  await app.press("id:tool-toggle-tc-3");
  await app.rightClick("id:image-tc-3-1");
  expect(app.menu()?.map(item=>item.label)).toEqual(["Open in new tab","Copy","Add to chat","Download"]);
  await app.chooseMenuItem("Add to chat");
  expect(app.texts()).toContain("mcp__browser__capture #2");
  expect(app.layout("id:workspace-reference-column")).toBeNull();
  await app.press("id:image-tc-3-1");
  await app.rightClick("id:lightbox-picture");
  await app.chooseMenuItem("Open in new tab");
  expect(app.layout("id:lightbox-close")).toBeNull();
  expect(app.layout("id:image-pane-picture")).not.toBeNull();
  await app.press("id:ref-close-image-1");
  await app.press("id:tool-toggle-tc-5");
  await app.waitFor("id:image-content-tc-5-0");
  await app.rightClick("id:image-tc-5-0");
  expect(app.menu()?.some(item=>item.label==="Open in Explorer")).toBe(false);
  await app.chooseMenuItem("Open in new tab");
  expect(app.layout("id:image-pane-picture")).not.toBeNull();
});

test("image menu uses local reveal for an owned file and omits it on the relay",async()=>{
  const app=await open("./FileActions.fixture.tsx",{platform:"windows",width:840,height:550,clock:{}});
  await app.waitFor("id:image-content-gallery-0");
  await app.rightClick("id:image-gallery-0");
  await app.chooseMenuItem("Open in Explorer");
  expect(app.texts()).toContain("desk|chat|/work/sample.png|reveal|false");
  await app.press("id:relay");
  await app.waitFor("id:image-content-remote-0");
  await app.rightClick("id:image-remote-0");
  expect(app.menu()?.map(item=>item.label)).not.toContain("Open in Explorer");
});

test("image menu reports a refused reveal inside the viewer",async()=>{
  const app=await open("./FileActions.fixture.tsx",{platform:"windows",width:840,height:550,clock:{}});
  await app.waitFor("id:image-content-gallery-0");
  await app.keyboard.press("f6");
  await app.press("id:image-gallery-0");
  await app.rightClick("id:lightbox-picture");
  await app.chooseMenuItem("Open in Explorer");
  await app.wait(80);
  expect(app.layout("id:lightbox-close")).not.toBeNull();
  expect(app.layout("id:lightbox-reveal-error")).not.toBeNull();
  expect(app.texts()).toContain("Explorer refused the file");
});

test("image menu refuses a stale selection after the chat changes",async()=>{
  const app=await open("./FileActions.fixture.tsx",{platform:"windows",width:840,height:550,clock:{}});
  await app.waitFor("id:image-content-gallery-0");
  await app.keyboard.press("f8");
  await app.rightClick("id:image-gallery-0");
  expect(app.menu()?.find(row=>row.label==="Add to chat")?.disabled).toBe(false);
  await app.wait(300);
  await app.chooseMenuItem("Add to chat");
  expect(app.texts()).toContain("other: 0 attached");
});

test("image menu checks write access again before adding the displayed file to a draft",async()=>{
  const app=await open("./FileActions.fixture.tsx",{platform:"windows",width:840,height:550,clock:{}});
  await app.waitFor("id:image-content-gallery-0");
  await app.keyboard.press("f9");
  await app.rightClick("id:image-gallery-0");
  expect(app.menu()?.find(row=>row.label==="Add to chat")?.disabled).toBe(false);
  await app.wait(300);
  await app.chooseMenuItem("Add to chat");
  expect(app.texts()).toContain("chat: 0 attached");
});

test("image evidence review shows provenance and cancels before staging",async()=>{
  const app=await open("./Evidence.fixture.tsx",{platform:"windows",width:900,height:880});
  await app.press("id:image-comment");
  await app.type("id:evidence-request","Check the tile.");
  await app.press("id:evidence-next");
  await app.waitFor("text:Stage for review");
  const caption=app.texts().find(t=>t.startsWith("Evidence 1") && t.includes("SHA-256"));
  expect(caption).toContain("Image art/tile.png");
  expect(caption).toContain("Revision ");
  expect(caption).toContain("32 \u00d7 18");
  expect(app.texts().some(t=>t.includes("Check the tile.") && t.includes("art/tile.png") && t.includes("sha256"))).toBe(true);
  await app.keyboard.press("escape");
  expect(app.texts()).toContain("Empty composer");
  expect(app.texts()).toContain("Uploads 0 · Sends 0");
});

function imageDelivery(){
  const {store,relay,calls}=connectedStore();
  store.draftMode.set(false);
  store.openImage(store.imageOwner(),"Tile","data:image/png;base64,Zm9v","/repo/tile.png");
  const key=store.evidenceTarget();
  expect(!!key).toBe(true);
  const file={id:"1",name:"tile.png",payload:"Zm9v",bytes:3};
  return {store,relay,calls,key,stage:()=>store.stageEvidence(key,file,"Check tile",()=>true)};
}

test("image evidence stages once then inserts the reviewed unsent draft only into the original empty chat",async()=>{
  const {store,key,stage,calls}=imageDelivery();
  const text=await stage();
  expect(store.composerDraft()).toBe("");
  expect(text).toBe("Check tile\n\n/repo/.kax/attachments/test-tile.png");
  expect(store.insertEvidence(key,text)).toBe(true);
  expect(store.insertEvidence(key,"Overwrite")).toBe(false);
  expect(store.composerDraft()).toBe(text);
  expect(calls.filter(row=>row.startsWith("relay:"))).toEqual(["relay:a:/repo:tile.png:Zm9v"]);
});

test("image evidence rejects lost write access and intervening drafts during staging",async()=>{
  for(const revoke of [false,true]){
    const {store,key,stage,relay}=imageDelivery();
    relay.uploadAttachment=async()=>{
      if(revoke)store.shared.permissions.set({a:"read"});
      else store.composerDraft.set("Existing work");
      return "/repo/image.png";
    };
    let rejected=false;
    try{await stage();}catch{rejected=true;}
    expect(rejected).toBe(true);
    expect(store.insertEvidence(key,"Overwrite")).toBe(false);
    expect(store.composerDraft()).toBe(revoke?"":"Existing work");
  }
});

test("image pane opens the authorized file from the tile with its resolved path",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1040,height:1050});
  await app.press("id:images");
  await app.press("id:tool-run-toggle-tc-1");
  await app.press("id:tool-toggle-tc-5");
  await app.wait(70);
  await app.hover("id:image-tc-5-0");
  await app.press("id:image-tab-tc-5-0");
  expect(app.texts()).toContain("/repo/out.png");
  expect(app.layout("id:image-pane-picture")).not.toBeNull();
});

test("tool images open lazily, step through the lightbox and resolve generated paths on the source",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1040,height:1050});
  await app.press("id:images");
  await app.press("id:tool-run-toggle-tc-1");
  expect(app.layout("id:image-tc-3-0")).toBeNull();
  await app.press("id:tool-toggle-tc-3");
  expect(app.texts()).toContain("Capture complete");
  expect(app.texts().join("").includes("iVBOR")).toBe(false);
  await app.press("id:image-tc-3-0");
  expect(app.texts()).toContain("1 of 2");
  await app.keyboard.press("right");
  expect(app.texts()).toContain("2 of 2");
  await app.keyboard.press("escape");
  await app.press("id:tool-toggle-tc-5");
  await app.wait(70);
  expect(app.layout("id:image-content-tc-5-0")!.height).toBeGreaterThan(50);
});

test("provider switch opens an unsent composer and cancel returns to the original",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1000,height:850});
  await app.press("id:models");
  await app.press("id:composer-model-btn");
  await app.press("id:effort-models");
  await app.press("id:provider-claude");
  await app.press("id:composer-model-default");
  await app.press("id:provider-confirm");
  expect(app.enabled("id:provider-send")).toBe(false);
  await app.paste("id:provider-text",{text:"Look at this change"});
  expect(app.enabled("id:provider-send")).toBe(true);
  await app.press("id:provider-close");
  expect(app.layout("id:provider-text")).toBeNull();
  expect(app.enabled("id:composer-input")).toBe(true);
});

test("provider switch preserves a late target but never sends or navigates in another view",async()=>{
  const {store,roster,relay,branches,calls,summary}=connectedStore();
  store.draftMode.set(false);
  roster({tracked:true});
  const f=store.providerFork;
  f.prepare("claude","default");
  f.confirm();
  f.edit("Check the launch");
  await f.send();
  relay.emit({type:"session.branchExport.result",sessionId:"chat",machineId:"a",requestId:"branch-1",
    sourceMachineId:"a",seed:{text:"earlier"},deferInputSupported:true,providerSwitchSupported:true});
  await f.settled();
  store.draftMode.set(true);
  relay.emit({type:"session.lifecycle",change:"created",requestId:branches[1].requestId,sessionId:"late",
    sourceMachineId:"a",summary:{...summary,sessionId:"late",vendor:"claude"}});
  expect(calls.at(-1)).toBe("relay:switch");
  store.draftMode.set(false);
  expect(f.draft()?.target).toBe("late");
  await f.send();
  const clientMsgId=f.draft()?.pending;
  store.draftMode.set(true);
  relay.emit({type:"session.inputAccepted",sourceMachineId:"a",sessionId:"late",clientMsgId});
  await f.settled();
  expect(store.draftMode()).toBe(true);
  store.draftMode.set(false);
  expect(f.draft()).toBeNull();
});

test("provider switch ignores foreign profiles and cannot change the connection on a model-only chat",()=>{
  const {store,roster,relay,calls}=connectedStore();
  store.draftMode.set(false);
  roster({vendor:"gemini",tracked:true});
  const profiles=store.providerFork;
  profiles.read();
  const result={type:"machine.providers.result",requestId:"provider-config",
    providers:[{vendor:"gemini",profiles:[{id:"api",name:"API",hasToken:true}]}]};
  relay.emit({...result,sourceMachineId:"b"});
  expect(profiles.profiles()).toEqual([]);
  relay.emit({...result,sourceMachineId:"a"});
  expect(profiles.profiles().map(p=>p.id)).toEqual(["api"]);
  profiles.profile("api");
  expect(calls).toEqual([]);
});

test("provider switch keeps the current profile visible but disabled on a model-only chat",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:950});
  await app.press("id:stop");
  await app.press("id:gemini-profile");
  await app.press("id:composer-model-btn");
  await app.press("id:effort-models");
  await app.waitFor("id:provider-profile-google");
  expect(app.accessibility("id:provider-profile-google")?.selected).toBe(true);
  expect(app.enabled("id:provider-profile-google")).toBe(false);
  expect(app.layout("id:provider-profile-proxy")).toBeNull();
  expect(app.enabled("id:composer-model-flash")).toBe(true);
});

test("provider switch opens configured profiles from a cold /model request",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:950});
  await app.press("id:profiles");
  await app.press("id:models");
  await app.paste("id:composer-input",{text:"/model"});
  await app.press("id:send-btn");
  await app.press("id:effort-models");
  await app.waitFor("id:provider-profile-proxy");
  expect(app.layout("id:provider-profile-cli")).toBeNull();
  await app.press("id:provider-profile-proxy");
  expect(app.texts()).toContain("profile:fixture:proxy");
});

test("provider switch keeps current credentials accessible while browsing a different vendor",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:950});
  await app.press("id:profiles");
  await app.press("id:models");
  await app.press("id:composer-model-btn");
  await app.press("id:effort-models");
  await app.waitFor("id:provider-profile-proxy");
  expect(app.layout("id:provider-profile-cli")).toBeNull();
  await app.press("id:provider-claude");
  await app.press("id:provider-profile-proxy");
  expect(app.texts()).toContain("profile:fixture:proxy");
  expect(app.layout("id:models-back")).not.toBeNull();
});

test("provider switch honors explicit local launch failures but accepts an older silent daemon",()=>{
  const {store,local,summary}=connectedStore();
  store.draftMode.set(false);
  local.emit({type:"daemon.info.result",machineId:"desk",capabilities:[]});
  local.emit({type:"session.list.result",sessions:[{...summary,sessionId:"local-chat",machineId:"desk",tracked:true}]});
  store.selectedSessionId.set("local-chat");
  expect(store.providerFork.canChoose("claude")).toBe(true);
  local.emit({type:"daemon.info.result",machineId:"desk",capabilities:[],
    unavailable:[{vendor:"claude",reason:"Missing executable"}]});
  expect(store.providerFork.canChoose("claude")).toBe(false);
  local.emit({type:"daemon.info.result",machineId:"desk",capabilities:[]});
  local.emit({type:"session.list.result",sessions:[{...summary,sessionId:"local-chat",machineId:"desk",tracked:true,vendor:"gemini"}]});
  expect(store.providerFork.available()).toBe(false);
});

test("model availability distinguishes missing harvest from a provider excluded by the host",()=>{
  const {store}=connectedStore();
  store.catalogs.set(new Map([["relay:a",[{vendor:"claude",id:"stale",label:"Stale"}]]]));
  expect(store.modelsFor("relay","a","codex").map(row=>row.id)).toEqual(["default"]);
  store.remoteMachines.update(rows=>rows.map(row=>({...row,capabilities:["codex"]})));
  expect(store.modelsFor("relay","a","claude")).toEqual([]);
  expect(store.modelsFor("relay","a","codex").map(row=>row.id)).toEqual(["default"]);
  store.remoteMachines.update(rows=>rows.map(row=>({...row,capabilities:[]})));
  expect(store.modelsFor("relay","a","claude").map(row=>row.id)).toEqual(["stale"]);
});

test("provider switch requires a new selection when a replacement catalog omits default",async()=>{
  const {store,roster,branches}=connectedStore();
  store.draftMode.set(false);
  roster({tracked:true});
  const f=store.providerFork;
  store.catalogs.set(new Map([["relay:a",[{vendor:"claude",id:"sonnet",label:"Sonnet"}]]]));
  f.prepare("claude","sonnet");
  f.confirm();
  f.edit("Continue");
  store.catalogs.set(new Map([["relay:a",[{vendor:"claude",id:"opus",label:"Opus"}]]]));
  await f.send();
  expect(branches.length).toBe(0);
  expect(f.canSend()).toBe(false);
  expect(f.selectedModel()).toBeUndefined();
  f.edit("Continue","opus");
  expect(f.canSend()).toBe(true);
  await f.send();
  expect(branches[0]?.model).toBe("opus");
});

test("provider switch resolves a removed model before export and pins that choice until launch",async()=>{
  const {store,roster,relay,branches}=connectedStore();
  store.draftMode.set(false);
  roster({tracked:true});
  const f=store.providerFork;
  const catalog=new Map([["relay:a",[{vendor:"claude" as const,id:"sonnet",label:"Sonnet"}]]]);
  store.catalogs.set(catalog);
  f.prepare("claude","sonnet");
  f.confirm();
  f.edit("Continue");
  store.catalogs.set(new Map());
  await f.send();
  expect(branches[0].model).toBeUndefined();
  store.catalogs.set(catalog);
  relay.emit({type:"session.branchExport.result",sessionId:"chat",machineId:"a",requestId:"branch-1",
    sourceMachineId:"a",seed:{text:"previous turn"},deferInputSupported:true,providerSwitchSupported:true});
  await f.settled();
  expect(branches.length).toBe(2);
  expect(branches[1].model).toBeUndefined();
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",requestId:branches[1].requestId,
    event:{kind:"error",data:{message:"Retry"}}});
  await f.send();
  await f.settled();
  expect(branches[2].requestId).toBe(branches[1].requestId);
  expect(branches[2].model).toBeUndefined();
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",requestId:branches[2].requestId,
    event:{kind:"error",data:{message:"Stopped"}}});
  f.cancel();
});

test("provider switch waits for Send and requires a deferred switch on the source machine",async()=>{
  const {store,roster,relay,branches,calls,summary}=connectedStore();
  store.draftMode.set(false);
  roster({tracked:true});
  const f=store.providerFork;
  f.read();
  relay.emit({type:"machine.providers.result",requestId:"provider-config",sourceMachineId:"a",providers:[
    {vendor:"codex",profiles:[{id:"cli",name:"CLI"},{id:"api",name:"API",hasToken:true}]},
    {vendor:"gemini",profiles:[],probe:{state:"fail"}},
  ]});
  expect(f.profiles().map(p=>p.id)).toEqual(["api"]);
  f.profile("cli");
  f.profile("api");
  expect(calls).toEqual(["relay:profile:chat:api"]);
  expect(f.canChoose("gemini")).toBe(false);
  f.prepare("claude","default");
  f.confirm();
  f.edit("Review the current branch");
  expect(branches.length).toBe(0);
  await f.send();
  expect(calls.at(-1)).toBe("relay:export");
  const exported={type:"session.branchExport.result",sessionId:"chat",machineId:"a",requestId:"branch-1",
    sourceMachineId:"a",seed:{text:"previous turn"},deferInputSupported:true};
  relay.emit({...exported,sourceMachineId:"b",providerSwitchSupported:true});
  expect(branches.length).toBe(1);
  relay.emit(exported);
  expect(f.error()).toContain("needs an update");
  await f.send();
  relay.emit({...exported,requestId:"branch-2",providerSwitchSupported:true});
  await f.settled();
  expect(calls.at(-1)).toBe("relay:switch");
  expect(branches[2].seed).toBeUndefined();
  expect(branches[2].followUp).toBeUndefined();
  relay.emit({type:"session.lifecycle",change:"created",requestId:branches[2].requestId,sessionId:"child",
    sourceMachineId:"a",summary:{...summary,sessionId:"child",vendor:"claude"}});
  await f.settled();
  expect(calls.at(-1)).toContain("relay:a:child:Review the current branch");
  relay.emit({type:"session.inputAccepted",sourceMachineId:"a",sessionId:"child",clientMsgId:f.draft()?.pending});
  await f.settled();
  expect(store.activeSession()?.sessionId).toBe("child");
});

test("rewind save failure prevents suspension and a reloaded pending input requires reconciliation",async()=>{
  const source={origin:"local",machineId:"m",sessionId:"s",vendor:"codex",cwd:"/repo",state:"alive",tracked:true,lastSeq:1} as const;
  const at={space:"live",side:"user",seq:1} as const;
  const messages:object[]=[];
  const host:Parameters<typeof rewindState>[0]={
    active:()=>source,context:()=>"local",allowed:()=>true,id:()=>"r",
    request:(_,m)=>messages.push(m),branch:()=>"b",add:()=>true,target:()=>({...source,sessionId:"next"}),
    stage:async(_,__,text)=>text,input:()=>messages.push({sent:true}),
  };
  let full=true;
  const disk=new Map<string,string>();
  const storage={keys:async()=>[...disk.keys()],getItem:async(k:string)=>disk.get(k)??null,
    setItem:async(k:string,v:string)=>{if (full) throw Error("quota");disk.set(k,v);},
    removeItem:async(k:string)=>{disk.delete(k);}};
  const r=rewindState(host,storage);
  const result={type:"session.rewind.result",machineId:"m",sessionId:"s",requestId:"r",version:"v",
    recovery:{prompt:{text:"First",attachments:[]},followUps:[{text:"Second",attachments:[]}],seed:{text:"private transcript"}}};
  r.open(at);
  r.receive("local",{...result,action:"preview",outcome:"preview"});
  await r.apply();
  expect(messages.length).toBe(1);
  expect(r.busy()).toBe(false);
  full=false;
  await r.apply();
  r.receive("local",{...result,action:"apply",outcome:"applied"});
  r.edit("Revised");
  await r.send();
  r.receive("local",{type:"session.lifecycle",change:"created",sessionId:"next",requestId:"b",
    summary:{...source,sessionId:"next"}});
  await r.settled();
  expect([...disk.values()][0].includes("private transcript")).toBe(false);
  r.receive("local",{type:"session.inputAccepted",sessionId:"next",clientMsgId:"wrong"});
  const restored=rewindState(host,storage);
  await restored.settled();
  restored.reopen(restored.saved()[0]);
  await restored.apply();
  restored.receive("local",{...result,action:"apply",outcome:"applied"});
  expect(restored.draft()?.text).toBe("Revised");
  const before=messages.length;
  await restored.send();
  expect(messages.length).toBe(before);
  restored.reconcile(true);
  await restored.settled();
  expect(restored.draft()?.text).toBe("Second");
  host.input=()=>{throw new Error("Transport offline");};
  await restored.send();
  expect(restored.draft()?.pending).toBeUndefined();
  expect(restored.error()).toBe("Transport offline");
  r.receive("local",{type:"session.inputAccepted",sessionId:"next",clientMsgId:"r"});
});

import { createInbox } from "./src/inbox";
import { createSettingsStore } from "./src/settings";
import { displayFamily, family, monoFamily, readFonts } from "./src/fonts";
import { AVAILABLE_FONTS, DEFAULT_FONTS } from "../packages/client/src/theme/fonts";

test("appearance fonts apply early edits and resets without restarting",async()=>{
  for(const role of ["body","display","mono"] as const){
    for(const name of AVAILABLE_FONTS[role]){
      const fonts=readFonts({[role]:name});
      expect(fonts[role]).toBe(name);
      expect(family(fonts,role).length).toBeGreaterThan(0);
    }
  }
  const store=createSettingsStore(undefined,async()=>{});
  const loading=store.load(async()=>JSON.stringify({fonts:DEFAULT_FONTS}));
  const fonts={display:"Fraunces",body:"Figtree",mono:"Space Mono"};
  store.update({fonts});
  await loading;
  expect(displayFamily()).toBe(family(fonts,"display"));
  expect(monoFamily()).toBe(family(fonts,"mono"));
  store.update({fonts:undefined});
  expect(displayFamily()).toBe(family(DEFAULT_FONTS,"display"));
  expect(monoFamily()).toBe(family(DEFAULT_FONTS,"mono"));
});

test("appearance remembers a disabled plugin theme and restores it offline without changing fonts",async()=>{
  const app=await open("./Fonts.fixture.tsx",{platform:"windows",width:1060,height:850});
  await app.press("id:enable");
  await app.press("id:edit");
  await app.press("id:settings-palette");
  if(!LocalDaemon.bundledThemes().includes('"kax.zero-theme"')){
    expect(app.layout("id:settings-preset-kax-zero-theme-zero")).toBeNull();
    return;
  }
  await app.press("id:settings-preset-kax-zero-theme-zero");
  expect(app.texts()).toContain("Geologica");
  await app.press("id:settings-theme-fonts");
  expect(app.texts()).toContain("Space Mono");
  await app.press("id:settings-close-btn");
  await app.press("id:disable");
  await app.press("id:edit");
  expect(app.texts()).toContain("Alaya Lab");
  expect(app.texts()).toContain("Saved: kax-zero-theme-zero");
  expect(app.texts()).toContain("Space Mono");
  await app.press("id:settings-palette");
  expect(app.layout("id:settings-preset-kax-zero-theme-zero")).toBeNull();
  await app.keyboard.press("escape");
  await app.press("id:settings-close-btn");
  await app.press("id:enable");
  await app.press("id:edit");
  expect(app.texts()).toContain("Gear Zero");
});

test("appearance plugin store apply uses the app's bundled palette and fonts even with a disabled machine",async()=>{
  const app=await open("./PluginInstall.fixture.tsx",{platform:"windows",width:1080,height:900});
  await app.press("id:bundled");
  const button="id:apply-theme-kax-zero-theme-zero";
  if(!LocalDaemon.bundledThemes().includes('"kax.zero-theme"')){
    expect(app.layout(button)).toBeNull();
    return;
  }
  await app.press(button);
  expect(app.texts()).toContain("Gear Zero · Space Grotesk");
  expect(app.enabled(button)).toBe(false);
  await app.press("id:disable-kax.zero-theme");
  expect(app.texts()).toContain("Alaya Lab · Space Grotesk");
  expect(app.layout(button)).toBeNull();
  await app.press("id:enable-kax.zero-theme");
  expect(app.texts()).toContain("Gear Zero · Space Grotesk");
});

test("appearance loads user palettes, ignoring malformed files and protecting built-in IDs",async()=>{
  const store=createSettingsStore();
  const base=store.palette.active();
  store.update({themePreset:"custom"});
  await store.palette.load(async()=>JSON.stringify([
    ["themes/custom",JSON.stringify({...base,id:"custom",name:"Custom"})],
    ["themes/bad","{"],
    ["themes/incomplete","{}"],
    ["themes/clone",JSON.stringify({...base,name:"Duplicate"})],
  ]));
  expect(store.palette.active().name).toBe("Custom");
  expect(store.palette.available().map(t=>t.name)).not.toContain("Duplicate");
  store.update({themePreset:"alaya-lab"});
  expect(store.palette.active().name).toBe("Alaya Lab");
});

test("appearance exports the selected theme without adopting its font recommendations",async()=>{
  const app=await open("./Fonts.fixture.tsx",{platform:"windows",width:1060,height:850});
  await app.press("id:edit");
  await app.press("id:settings-font-display");
  await app.press("id:font-choice-Fraunces");
  expect(app.layout("id:settings-theme-fonts")).not.toBeNull();
  await app.press("id:settings-export-theme");
  expect(app.texts()).toContain("alaya-lab");
  expect(app.texts()).toContain("Fraunces");
  await app.press("id:settings-palette");
  await app.press("id:settings-preset-quiet-editorial");
  expect(app.layout("id:settings-theme-fonts")).toBeNull();
  await app.press("id:settings-export-theme");
  expect(app.texts()).toContain("quiet-editorial");
  expect(app.texts()).toContain("Fraunces");
});

test("appearance fonts recover each role independently and the theme keeps the code font",async()=>{
  expect(normalizeSettings({fonts:{display:"Fraunces",body:"Instrument Serif",mono:"Space Mono"}}).fonts)
    .toEqual({display:"Fraunces",body:"Geologica",mono:"Space Mono"});
  const app=await open("./Fonts.fixture.tsx",{platform:"windows",width:1060,height:850});
  await app.press("id:edit");
  for(const [role,font] of [["display","Fraunces"],["body","Figtree"],["mono","Space Mono"]]){
    await app.press("id:settings-font-"+role);
    await app.press("id:font-choice-"+font);
  }
  await app.press("id:settings-close-btn");
  await app.press("id:edit");
  for(const font of ["Fraunces","Figtree","Space Mono"])expect(app.texts()).toContain(font);
  await app.press("id:settings-theme-fonts");
  expect(app.texts().filter(t=>t==="Geologica").length).toBe(2);
  expect(app.texts()).toContain("Space Mono");
});

test("transcript detail keeps a steer inside the folded turn even at errors only",()=>{
  let state=emptyTranscriptState();
  for(const [i,event] of [
    {kind:"user_message",data:{text:"Original"}},
    {kind:"user_message",data:{text:"Keep the tests",steer:true,name:"Alex"}},
    {kind:"assistant_text",data:{text:"Done"}},
    {kind:"state_update",data:{state:"idle",stopReason:"end_turn"}},
  ].entries())state=reduceSessionEvent(state,{type:"session.event",seq:i+1,sessionId:"s",event});
  const display=buildTranscriptDisplay(state,new WeakSet(),null,10,"error");
  expect(display.rounds.map(r=>r.prompt)).toEqual(["Original"]);
  expect(display.items.filter(row=>row.kind==="entry" && row.entry.log?.note==="Keep the tests").length).toBe(1);
});

test("transcript detail announces quiet chunks, skips repeated words and keeps injected text private",async()=>{
  const app=await open("./TranscriptDetail.fixture.tsx",{platform:"windows",width:1024,height:900});
  const announcement=()=>app.accessibility("id:transcript-announcer")?.name;
  await app.waitUntil(()=>announcement()==="Agent: The build finished.");
  await app.press("id:report-more");
  await app.wait(250);
  await app.press("id:report-more");
  await app.press("id:report-tool");
  expect(announcement()).toBe("Agent: The build finished.");
  await app.waitUntil(()=>announcement()==="Agent: More. More.");
  await app.press("id:report-next");
  await app.waitUntil(()=>announcement()==="You: Next");
  await app.press("id:report-more");
  await app.press("id:report-switch");
  await app.wait(1050);
  expect(announcement()??"").toBe("");
});

test("transcript detail protects injected text until Debug and a separate disclosure",async()=>{
  const app=await open("./TranscriptDetail.fixture.tsx",{platform:"windows",width:1024,height:900});
  await app.waitUntil(()=>app.texts().includes("The build finished."));
  const exposed=()=>app.texts().some(t=>t.includes("Use pnpm."));
  for(const level of ["debug","info","trace"]){
    expect(exposed()).toBe(level==="info");
    await app.press("id:open-detail");
    await app.press("id:settings-log");
    await app.press("id:settings-log-"+level);
    await app.press("id:settings-close-btn");
    expect(exposed()).toBe(false);
    if(level==="info"){
      expect(app.layout("id:sent-input-u-1")).toBeNull();
    }else{
      await app.waitFor("id:sent-input-u-1");
      expect(app.texts()).toContain("full input sent to the model (+10 injected chars)");
      await app.press("id:sent-input-u-1");
      expect(exposed()).toBe(true);
      if(level==="trace")await app.press("id:round-header-u-1");
      expect(exposed()).toBe(true);
    }
  }
});

test("transcript detail reveals payloads only after choosing Trace and expanding the log",async()=>{
  const app=await open("./TranscriptDetail.fixture.tsx",{platform:"windows",width:1024,height:900});
  await app.waitUntil(()=>app.texts().includes("The build finished."));
  expect(app.texts().some(t=>t.includes("Terminal disconnected"))).toBe(true);
  expect(app.texts()).not.toContain("Raw transcript line");
  await app.press("id:open-detail");
  await app.press("id:settings-log");
  await app.press("id:settings-log-trace");
  await app.press("id:settings-close-btn");
  await app.press("id:round-header-u-1");
  await app.waitFor("id:log-native:4:0");
  expect(app.accessibility("id:log-native:4:0")?.label).toBe("Trace: Raw transcript line");
  expect(app.texts().some(t=>t.includes("build diagnostic"))).toBe(false);
  await app.press("id:log-native:4:0");
  expect(app.texts().some(t=>t.includes("build diagnostic") && t.includes("24"))).toBe(true);
});

test("transcript detail keeps raw lines out of the answer and follows the shared severity ladder",()=>{
  let state=emptyTranscriptState();
  for(const [index,event] of [
    {kind:"user_message",data:{text:"Hello"}},
    {kind:"assistant_text",data:{text:"The answer"}},
    {kind:"status",data:{phase:"running",reason:"Terminal disconnected"}},
    {kind:"status",data:{phase:"interrupted"}},
    {kind:"transcript_line",data:{text:"internal payload"}},
  ].entries())state=reduceSessionEvent(state,{type:"session.event",sessionId:"s",seq:index+1,event});
  const view=(level:"error"|"warn"|"info"|"debug"|"trace")=>buildTranscriptDisplay(state,undefined,null,10,level);
  expect(view("info").rounds[0].answer).toBe("The answer");
  const logs=(level:Parameters<typeof view>[0])=>view(level).items.flatMap(row=>
    row.kind==="entry" && row.entry.log?[row.entry.log]:[]);
  expect(logs("error")).toEqual([]);
  expect(logs("warn").map(log=>log.note)).toEqual(["Terminal disconnected"]);
  expect(logs("info").map(log=>log.level)).toEqual(["warn","info"]);
  expect(logs("debug").some(log=>log.body==="internal payload")).toBe(false);
  expect(logs("trace").some(log=>log.body==="internal payload")).toBe(true);
  expect(view("trace").rounds[0].answer).toBe("The answer");
});

test("notification modes support keyboard selection, independent task alerts and translated hints",async()=>{
  const app=await open("./NotificationSettings.fixture.tsx",{platform:"windows",width:1060,height:900});
  expect(app.texts()).toContain("background:true:0");
  await app.press("id:settings-request-notif-btn");
  expect(app.texts()).toContain("background:true:1");
  await app.press("id:settings-notify-off");
  expect(app.texts()).toContain("off:true:1");
  await app.keyboard.press("right");
  expect(app.texts()).toContain("background:true:2");
  await app.keyboard.press("right");
  expect(app.texts()).toContain("always:true:3");
  await app.press("id:settings-notify-background-tasks");
  expect(app.texts()).toContain("always:false:3");
  await app.keyboard.press("f7");
  expect(app.texts()).toContain("通知");
  expect(app.texts()).not.toContain("Show notifications");
});

test("notification delivery suppresses replays and settled prompts and rejects clicks in another account",async()=>{
  const {store,relay,roster}=connectedStore();
  store.relayUrl.set("https://relay.example");
  store.relayAccountId.set("one");
  roster({lastSeq:4,name:"Release"});
  const sent:{id:string;body:string;kind:string;background:boolean}[]=[];
  const closed:string[]=[];
  let focused=0;
  store.alerts.connect({async show(request,background){sent.push({...request,background});},
    close:id=>closed.push(id),focus:()=>{focused++;}});
  function emit(seq:number,kind:string,data:object,ts=new Date().toISOString()){
    relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq,ts,event:{kind,data}});
  }
  const done={state:"idle",stopReason:"end_turn"};
  emit(4,"state_update",done);
  emit(5,"state_update",done,"2020-01-01T00:00:00Z");
  emit(6,"agent_question",{requestId:"q",questions:[{prompt:"Question?"}]});
  emit(7,"question_answered",{requestId:"q"});
  emit(8,"permission_request",{requestId:"run",tool:"Read"});
  await new Promise(resolve=>setTimeout(resolve,500));
  expect(sent.map(n=>n.kind)).toEqual(["approval"]);
  expect(sent[0].background).toBe(true);
  emit(9,"permission_withdrawn",{requestId:"run"});
  expect(closed).toEqual([sent[0].id]);
  store.settings.update(s=>({...s,notificationMode:"off"}));
  emit(10,"state_update",done);
  expect(store.inbox.rows().some(r=>r.title==="Finished: Release")).toBe(true);
  expect(sent.length).toBe(1);
  store.settings.update(s=>({...s,notificationMode:"always"}));
  emit(11,"assistant_text",{text:"Ready   now"});
  emit(12,"state_update",done);
  emit(12,"state_update",done);
  expect(sent.length).toBe(2);
  expect(sent[1].body).toBe("Ready now");
  expect(sent[1].background).toBe(false);
  store.alerts.press(sent[1].id);
  expect(focused).toBe(1);
  emit(13,"permission_request",{requestId:"later",tool:"Read"});
  store.relayAccountId.set("two");
  store.alerts.press(sent[1].id);
  await new Promise(resolve=>setTimeout(resolve,500));
  expect(sent.length).toBe(2);
  expect(focused).toBe(1);
  store.alerts.dispose();
});

test("notification delivery keeps a real click target across a burst suppressed in front",()=>{
  const {store,relay}=connectedStore();
  store.relayUrl.set("https://relay.example");
  store.relayAccountId.set("one");
  const sent:string[]=[];
  let focused=false;
  store.alerts.connect({canShow:()=>!sent.length,async show(request){sent.push(request.id);},
    close(){},focus(){focused=true;}});
  for(let seq=1;seq<=202;seq++)relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq,
    ts:new Date().toISOString(),event:{kind:"state_update",data:{state:"idle",stopReason:"end_turn"}}});
  expect(sent.length).toBe(1);
  store.alerts.press(sent[0]);
  expect(focused).toBe(true);
  store.alerts.dispose();
});

test("notification delivery on a quiet host accepts a first mention after the connection seed",async()=>{
  const {store,relay}=connectedStore();
  store.relayUrl.set("https://relay.example");
  store.relayAccountId.set("one");
  const kinds:string[]=[];
  store.alerts.connect({async show(request){kinds.push(request.kind);},close(){},focus(){}});
  await new Promise(resolve=>setTimeout(resolve,5100));
  relay.emit({type:"mention.state",sourceMachineId:"a",sessionId:"chat",pending:{me:1}});
  expect(kinds).toEqual(["mention"]);
  store.alerts.dispose();
});

test("notification delivery excludes unregistered chats and hidden agent sessions",()=>{
  const {store,relay,roster}=connectedStore();
  store.relayUrl.set("https://relay.example");
  store.relayAccountId.set("one");
  let count=0;
  store.alerts.connect({async show(){count++;},close(){},focus(){}});
  for(const [i,change] of [{cwd:"/private"},{automated:true},{parentSessionId:"parent"},{}].entries()){
    roster(change);
    relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:i+1,ts:new Date().toISOString(),
      event:{kind:"state_update",data:{state:"idle",stopReason:"end_turn"}}});
    expect(count).toBe(i===3?1:0);
  }
  store.alerts.dispose();
});

test("notification inbox persists activity but never matches a different account's session",async()=>{
  let data="invalid json";
  const disk={getItem:async()=>data,setItem:async(_k:string,value:string)=>{data=value;}};
  const s={sessionId:"same",machineId:"machine",name:"Release",vendor:"codex",cwd:"/repo",lastSeq:0,state:"alive" as const};
  const make=(account:string)=>createInbox(()=>[s],()=>({}),()=>account,()=>5);
  const first=make("alpha");
  await first.load(disk);
  first.receive(s,{id:"3",kind:"done",title:"Finished: Release",body:"Done"},123);
  first.mark(first.rows());
  await new Promise(resolve=>setTimeout(resolve,10));
  const second=make("beta");
  await second.load(disk);
  expect(second.rows()).toEqual([]);
  const reopened=make("alpha");
  await reopened.load(disk);
  expect(reopened.rows().length).toBe(1);
  expect(reopened.count()).toBe(0);
});

test("notification inbox keeps waiting questions and approvals after clearing read activity",async()=>{
  const app=await open("./Inbox.fixture.tsx",{platform:"windows",width:960,height:820});
  await app.wait(70);
  await app.press("id:rail-approvals-btn");
  expect(app.texts()).toContain("Ship today?");
  expect(app.texts()).toContain("Prepare notes");
  await app.press("id:inbox-mark");
  await app.press("id:inbox-clear");
  expect(app.texts().filter(t=>t==="Waiting for you").length).toBe(2);
  await app.press("id:inbox-close");
  await app.press("id:resolve");
  await app.wait(70);
  await app.press("id:rail-approvals-btn");
  expect(app.texts()).toContain("Finished: Release");
  await app.press("id:inbox-clear");
  expect(app.texts()).toContain("No notifications yet.");
});

test("notification inbox retains a failed request and retries the same chat",async()=>{
  const app=await open("./Inbox.fixture.tsx",{platform:"windows",width:960,height:820});
  await app.press("id:fail-attach");
  await app.press("id:rail-approvals-btn");
  await app.waitFor("text:Ship today?");
  await app.press("text:Ship today?");
  expect(app.texts()).toContain("Could not open this session.");
  expect(app.texts()).toContain("Selected: previous");
  await app.press("text:Ship today?");
  await app.waitUntil(()=>!app.layout("id:inbox-close"));
  expect(app.texts()).toContain("Selected: notify");
});

test("notification inbox caps its attention badge at 99+",async()=>{
  const app=await open("./Inbox.fixture.tsx",{platform:"windows",width:960,height:820});
  await app.press("id:many");
  await app.waitUntil(()=>app.texts().includes("99+"));
});

test("pane failure clears on navigation without requiring a manual retry",async()=>{
  const app=await open("./Failure.fixture.tsx",{platform:"windows",width:650,height:520});
  await app.press("id:navigate");
  expect(app.texts()).toContain("Recovered");
});

test("pane failure isolates a render error and allows redacted diagnostics and retry",async()=>{
  const app=await open("./Failure.fixture.tsx",{platform:"windows",width:650,height:520});
  await app.press("id:other");
  await app.press("id:diagnostics-open");
  const report=app.value("id:diagnostics-preview")!;
  expect(report.includes("Cannot load preview")).toBe(true);
  expect(report.includes("private123")).toBe(false);
  expect(app.clipboardItem()).toBeNull();
  await app.press("id:pane-retry");
  await app.waitUntil(()=>app.texts().includes("Recovered"));
  expect(app.texts()).toContain("Other pane: 1");
});

test("prompt actions reveal the full sent date on hover alongside rewind",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1050,height:930});
  await app.press("id:rewind");
  const fullDate=()=>app.texts().some(text=>text.includes("2025") && /\d{1,2}[:.]\d\d/.test(text));
  expect(fullDate()).toBe(false);
  await app.hover("id:message-sent-2");
  await app.waitUntil(fullDate);
  expect(app.enabled("id:message-rewind-2")).toBe(true);
});

test("rewind dialog leaves conflicted files untouched and recovers an editable draft",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1050,height:930});
  await app.press("id:rewind");
  await app.press("id:message-rewind-2");
  await app.wait(80);
  expect(app.enabled("id:rewind-file-1")).toBe(false);
  await app.press("id:rewind-file-0");
  await app.press("id:rewind-apply");
  await app.wait(100);
  expect(app.texts()).toContain("Restored 1 selected files. Other project files were kept.");
  expect(app.texts()).toContain("Nothing is sent automatically. Each recovered input needs its own Send.");
  expect(app.enabled("id:rewind-text")).toBe(true);
  await app.press("id:rewind-discard");
  await app.wait(80);
  expect(app.layout("id:rewind-send")).toBeNull();
});

test("rewind freezes selected paths, sends nothing until requested and waits for each acceptance", async()=>{
  const {store,relay,summary,roster,calls,rewinds,branches,languages} = connectedStore();
  store.updateSettings({replyLanguage:"de"});
  store.draftMode.set(false);
  roster({tracked:true});
  const r = store.rewind;
  const at = {space:"live",side:"user",seq:4} as const;
  await r.open(at);
  expect(rewinds[0].action).toBe("preview");
  const recovery = {at,prompt:{text:"Review",replyLanguage:" ",attachments:[{name:"a.png",mediaType:"image/png",base64:"AA=="}]},
    seed:{text:"Earlier context"},followUps:[{text:"Then report",attachments:[]}],retainedQueueCount:0,
    filePreview:{state:"available",files:[{path:"safe",change:"remove"},{path:"edit",conflict:"Changed"}],omitted:2}};
  const reply = {type:"session.rewind.result",sourceMachineId:"a",machineId:"a",sessionId:"chat",
    requestId:rewinds[0].requestId,action:"preview",outcome:"preview",version:"v",recovery};
  relay.emit({...reply,sourceMachineId:"b"});
  expect(r.preview()).toBeNull();
  relay.emit(reply);
  r.toggle("safe");
  r.toggle("edit");
  r.toggle("absent");
  await r.apply();
  expect(rewinds[1]).toEqual({...rewinds[0],action:"apply",expectedVersion:"v",fileSelection:["safe"]});
  relay.emit({...reply,action:"apply",outcome:"error",error:"Lost reply",sourceSuspended:true});
  r.toggle("safe");
  await r.apply();
  expect(rewinds[2]).toEqual(rewinds[1]);
  const reads=relay.roundReads.length;
  relay.emit({...reply,action:"apply",outcome:"applied"});
  expect(relay.roundReads.length).toBe(reads+1);
  expect(calls.length).toBe(0);
  r.edit("Changed");
  const stale=r.send();
  store.draftMode.set(true);
  store.draftMode.set(false);
  r.reopen(r.saved()[0]);
  await stale;
  expect(branches.length).toBe(0);
  await r.send();
  expect(branches[0].rewindRequestId).toBe(reply.requestId);
  expect(calls).toEqual(["relay:branch"]);
  relay.emit({type:"session.lifecycle",change:"created",sessionId:"next",requestId:"branch-1",
    sourceMachineId:"a",summary:{...summary,sessionId:"next"}});
  await r.settled();
  expect(calls.some(c=>c.includes("a:/repo:a.png:AA=="))).toBe(true);
  expect(calls.some(c=>c.includes("a:next:Changed"))).toBe(true);
  expect(languages).toEqual(["German (Deutsch)"]);
  const accepted = {type:"session.inputAccepted",sessionId:"next",sourceMachineId:"a",clientMsgId:r.draft()?.pending};
  relay.emit({...accepted,sourceMachineId:"b"});
  expect(r.draft()?.text).toBe("Changed");
  relay.emit(accepted);
  await r.settled();
  expect(r.draft()?.text).toBe("Then report");
  expect(calls.some(c=>c.includes("Then report"))).toBe(false);
  await r.discard();
  relay.emit({...reply,action:"discard",outcome:"discarded"});
  await r.settled();
  expect(r.draft()).toBeNull();
});

test("busy chats explain unavailable model changes while keeping effort adjustable",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:950});
  await app.press("id:plan");
  await app.press("id:efforts");
  await app.hover("id:composer-model-btn");
  await app.waitUntil(()=>app.texts().includes("Wait for the current turn to finish before changing the model."));
  await app.press("id:composer-model-btn");
  expect(app.texts()).toContain("The model's default: Medium");
  await app.keyboard.press("end");
  expect(app.texts()).toContain("High");
  await app.press("id:effort-models");
  expect(app.texts()).toContain("Wait for the current turn to finish before changing the model.");
  expect(app.enabled("id:composer-model-next")).toBe(false);
  await app.keyboard.press("escape");
  await app.press("id:bound-default");
  expect(app.accessibility("id:composer-model-btn")?.description).toBe("请等待当前回合结束后再更改模型。");
  await app.press("id:settle");
  await app.press("id:stop");
  await app.press("id:efforts");
  await app.press("id:composer-model-btn");
  await app.press("id:effort-models");
  await app.waitUntil(()=>app.enabled("id:composer-model-next"));
  expect(app.texts().includes("请等待当前回合结束后再更改模型。")).toBe(false);
});

test("reasoning effort picker follows the deferred model and accepts its highest level",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:950});
  await app.press("id:stop");
  await app.press("id:pending-effort");
  await app.press("id:composer-model-btn");
  expect(app.texts()).toContain("Next");
  expect(app.texts()).toContain("The model's default: High");
  expect(app.layout("id:effort-stop-medium")).toBeNull();
  await app.keyboard.press("end");
  expect(app.texts()).toContain("Ultra");
  await app.keyboard.press("escape");
  await app.type("id:composer-input","check effort");
  await app.press("id:send-btn");
  expect(app.texts()).toContain("Sent: medium");
  await app.press("id:no-levels");
  await app.press("id:composer-model-btn");
  expect(app.texts()).toContain("Ultra");
  await app.keyboard.press("escape");
  await app.type("id:composer-input","check effort");
  await app.press("id:send-btn");
  expect(app.texts()).toContain("Sent: ultra");
});

test("reasoning effort picker resets stale levels and reports the model default", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:950});
  await app.press("id:stop");
  await app.press("id:efforts");
  await app.press("id:composer-model-btn");
  expect(app.texts()).toContain("The model's default: Medium");
  expect(app.enabled("id:effort-reset")).toBe(false);
  expect(app.layout("id:effort-slider")!.height).toBeGreaterThan(10);
  await app.keyboard.press("left");
  expect(app.texts()).toContain("A little thinking: fast and cheap, for routine work.");
  await app.keyboard.press("right");
  expect(app.enabled("id:effort-reset")).toBe(false);
  expect(app.enabled("id:effort-models")).toBe(true);
  await app.press("id:effort-models");
  expect(app.layout("id:composer-model-next")!.height).toBeGreaterThan(10);
  await app.keyboard.press("down");
  await app.press("id:models-back");
  expect(app.enabled("id:effort-reset")).toBe(false);
  await app.keyboard.press("end");
  expect(app.enabled("id:effort-reset")).toBe(true);
  await app.keyboard.press("escape");
  await app.press("id:no-levels");
  await app.press("id:composer-model-btn");
  expect(app.texts()).toContain("This model does not take this level, so the agent's own applies");
  await app.press("id:effort-reset");
  expect(app.texts().includes("High")).toBe(false);
});

const blenderFixture=()=>open("./Blender.fixture.tsx",{platform:"windows",width:980,height:1100});
const dismissBlender="id:dismiss-save-01234567-89ab-4def-8123-012345678903";
test("Blender evidence on empty chat: dismissal requires approval, observer loses evidence",async()=>{
  const app=await blenderFixture();
  await app.waitFor(dismissBlender);
  await app.press(dismissBlender);
  await app.keyboard.press("escape");
  expect(app.texts()).toContain("No changes");
  await app.press(dismissBlender);
  await app.press("id:allow-save-action");
  await app.waitFor("text:blender.editor.dismissSave");
  await app.press("id:observe");
  expect(app.texts().includes("Oak · Blender save 1")).toBe(false);
});

test("Blender review rechecks the inspected receipt before closing",async()=>{
  const app=await blenderFixture();
  await app.waitFor(dismissBlender);
  await app.press("id:inspected-save");
  await app.press("id:change");
  await app.press("id:close-save");
  await app.press("id:allow-save-action");
  await app.waitFor("text:The receipt changed. Inspect its current outcome before closing.");
  expect(app.texts()).toContain("No changes");
  await app.press("id:switch");
  expect(app.texts().includes("Oak · Blender save 1")).toBe(false);
});

test("Blender review and put-back independently confirm the inspected bytes and binding",async()=>{
  const app=await blenderFixture();
  await app.waitFor(dismissBlender);
  await app.press("id:review-document");
  await app.waitFor("id:allow-save-action");
  expect(app.texts()).toContain("No changes");
  await app.press("id:allow-save-action");
  await app.waitFor("id:put-back");
  const report="id:report-01234567-89ab-4def-8123-012345678903";
  await app.press(report);
  await app.press(report);
  await app.press("id:put-back");
  await app.waitFor("id:allow-save-action");
  expect(app.texts()).toContain("Exported");
  await app.press("id:allow-save-action");
  await app.waitFor("text:Bound");
});

test("Blender review sends the inspected outcome only on approval",async()=>{
  const app=await blenderFixture();
  await app.waitFor(dismissBlender);
  await app.press("id:inspected-save");
  await app.press("id:close-save");
  expect(app.texts()).toContain("No changes");
  await app.press("id:allow-save-action");
  await app.waitFor("text:blender.editor.closeSave");
});

test("message coins cancel restores the exact draft for an ordinary send",async()=>{
  const app=await open("./MessageCoins.fixture.tsx",{platform:"windows",width:860,height:800});
  await app.press("id:message-coins");
  await app.press("id:review-coins");
  await app.press("id:send");
  await app.waitFor("id:coin-approve");
  expect(app.texts()).toContain("Create the moonlit courtyard.");
  await app.keyboard.press("escape");
  expect(app.texts()).toContain("No changes");
  await app.press("id:coin-ordinary");
  expect(app.texts()).toContain("Ordinary: Create the moonlit courtyard.");
});

test("message coins preserve uncertain submissions and reject mismatched reviews",async()=>{
  const {store,local,calls,summary}=connectedStore();
  store.draftMode.set(false);
  local.emit({type:"daemon.info.result",machineId:"desk"});
  store.machinePlugins.set({desk:[{enabled:true,manifest:{id:"kax.gear-zero-assets",name:"Assets",version:"1"}}]});
  local.emit({type:"session.list.result",sessions:["game","other"].map(sessionId=>({...summary,sessionId,machineId:"desk"}))});
  store.selectedSessionId.set("game");
  const c=store.coins;
  c.selected.set(true);
  c.limit.set("25");
  const answer=(value:unknown)=>local.emit({type:"plugin.result",requestId:calls.at(-1),pluginId:"kax.gear-zero-assets",
    contributionId:"kax.gear-zero-assets.editor",instanceId:"composer-game",
    context:{machineId:"desk",sessionId:"game",workspacePath:"/repo"},result:{ok:true,value}});
  const quote={machineId:"desk",sessionId:"game",project:"/repo",kind:"send",words:null,token:"e".repeat(32),
    server:"https://gearzero.ai",accountId:"Demo",coins:100,spent:0,held:0,remaining:25,limit:25,text:"Sky"};
  await store.sendMessage("Sky");
  answer({...quote,text:"Different"});
  expect(c.quote()).toBeNull();
  expect(c.retained()[0].text).toBe("Sky");
  await store.sendMessage("Sky");
  answer(quote);
  const reviewed=c.quote()!;
  expect(reviewed.limit).toBe(25);
  c.approve(reviewed);
  c.approve(reviewed);
  expect(calls.filter(x=>x.includes(":confirm:")).length).toBe(1);
  store.selectedSessionId.set("other");
  expect(c.retained()).toEqual([]);
  store.selectedSessionId.set("game");
  expect(c.retained()[1].uncertain).toBe(true);
  c.forget(c.retained()[1],true);
  expect(calls.includes("local:Sky")).toBe(false);
  c.selected.set(true);
  c.limit.set("0");
  await store.sendMessage("Sky");
  answer({...quote,limit:0,remaining:0});
  expect(c.quote()).toBeNull();
  expect(calls.filter(x=>x.includes(":confirm:")).length).toBe(2);
  answer({submitted:true});
  answer({mode:"message",paused:false,pendingDeliveries:0,
    receipt:{id:"receipt",accountId:"Demo",server:quote.server,text:"Sky"}});
  c.words.set("Sky");
  c.spoken.set("25");
  c.grant();
  answer({...quote,words:"Sky",kind:"spoken",accountId:"other"});
  expect(c.quote()).toBeNull();
  c.grant();
  answer({...quote,words:"Sky",kind:"spoken"});
  expect(c.quote()?.kind).toBe("spoken");
  c.cancel(c.quote()!);
  c.revoke();
  expect(calls.at(-1)).toContain(":revoke:");
});

test("automatic spending requires local approval for the selected account and environment",async()=>{
  const app=await open("./Spending.fixture.tsx",{platform:"windows",width:860,height:800});
  await app.waitUntil(()=>app.texts().includes("Alex: Off"));
  await app.press("id:spending-review");
  await app.waitFor("id:spending-approve");
  expect(app.texts().join(" ")).toContain("Balance read: 300 coins");
  await app.keyboard.press("escape");
  expect(app.texts()).toContain("No changes");
  await app.press("id:spending-environment");
  await app.press("id:spending-server-1");
  await app.waitUntil(()=>app.enabled("id:spending-review"));
  await app.press("id:spending-review");
  await app.waitFor("id:spending-approve");
  await app.press("id:spending-approve");
  await app.waitFor("id:spending-disable-49f71cbc-4364-450e-9bff-5880d596c68f");
  expect(app.texts()).toContain("Confirmed https://zero-staging.alayalab.ai");
  await app.press("id:spending-disable-49f71cbc-4364-450e-9bff-5880d596c68f");
  await app.waitUntil(()=>app.texts().includes("Alex: Off"));
  expect(app.texts()).toContain("Disabled https://zero-staging.alayalab.ai");
});

test("agent reply language can follow the host and switch independently of the app",async()=>{
  const app=await open("./Account.fixture.tsx",{platform:"windows",width:1100,height:900,locale:"en-US"});
  await app.press("id:settings-nav-appearance");
  await app.press("id:settings-reply");
  await app.press("id:reply-app");
  expect(app.texts()).toContain("Same as the app (English)");
  await app.setLocaleSettings({languages:["ja-JP"]});
  expect(app.texts()).toContain("アプリと同じ（日本語）");
  await app.press("id:settings-reply");
  await app.press("id:reply-de");
  expect(app.texts()).toContain("Deutsch");
  expect(app.texts()).toContain("言語");
});

test("agent reply language follows per-message choices without changing visible prompts", async () => {
  const {store,roster,languages,calls,local,summary}=connectedStore();
  store.draftMode.set(false);
  roster({tracked:true});
  store.updateSettings({locale:"ja",replyLanguage:"app"});
  await store.sendMessage("First");
  store.updateSettings({replyLanguage:"zh-TW"});
  await store.sendMessage("Second");
  store.updateSettings({replyLanguage:"off"});
  await store.sendMessage("Third");
  local.emit({type:"session.list.result",sessions:[{...summary,sessionId:"desk",machineId:"desk"}]});
  store.selectedSessionId.set("desk");
  store.updateSettings({replyLanguage:"fr"});
  await store.sendMessage("Local");
  expect(languages).toEqual(["Japanese (日本語)","Traditional Chinese (繁體中文)",null,"French (Français)"]);
  expect(calls).toContain("relay:First");
  expect(calls).toContain("local:Local");
});

test("reasoning effort follows chat ownership, model support and explicit resets", async () => {
  const {store,relay,roster,efforts} = connectedStore();
  store.draftMode.set(false);
  const models = [{vendor:"codex",id:"first",efforts:["low","high"],defaultEffort:"low"},
    {vendor:"codex",id:"second",efforts:["medium"],defaultEffort:"medium"}];
  relay.emit({type:"machine.models.result",sourceMachineId:"a",models});
  roster({model:"first",tracked:true});
  store.updateSettings({effortByVendor:{codex:"high"}});
  await store.sendMessage("First message");
  store.updateSettings({effortByVendor:{codex:"low"}});
  await store.sendMessage("Same preference");
  roster({model:"second",tracked:true});
  await store.sendMessage("Use supported default");
  expect(efforts).toEqual(["high","high","medium"]);
  store.chooseEffort("default",false);
  roster({model:"first",tracked:true});
  await store.sendMessage("Reset");
  expect(efforts[3]).toBe("low");
  expect(store.settings().effortByVendor.codex).toBeUndefined();
});

test("background command ignores a spoofed relay source and late windows after closing", () => {
  const {store,calls,relay,roster} = connectedStore();
  store.draftMode.set(false);
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:1,
    event:{kind:"tool_call",data:{toolCallId:"c",name:"Bash",input:{command:"build"}}}});
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:2,
    event:{kind:"tool_result",data:{toolCallId:"c",backgroundTaskId:"job",output:"started"}}});
  roster({vendor:"claude"});
  store.openBackgroundShell("job");
  const tab = store.activeReferenceTab();
  if (tab?.kind!=="task") throw new Error("No task tab");
  const results:string[] = [];
  store.taskOutput.read(tab,0,window=>results.push(window?.text??"error"));
  expect(calls).toEqual(["relay:a:chat:job:0"]);
  const reply = {type:"session.taskOutput.result",machineId:"a",sessionId:"chat",
    taskId:"job",requestId:"read-1",text:"Output",offset:6,size:6};
  relay.emit({...reply,sourceMachineId:"b"});
  expect(results.length).toBe(0);
  relay.emit({...reply,sourceMachineId:"a"});
  expect(results).toEqual(["Output"]);
  store.taskOutput.read(tab,6,window=>results.push(window?.text??"error"));
  store.closeTab(tab.id);
  relay.emit({...reply,sourceMachineId:"a",requestId:"read-2"});
  expect(results).toEqual(["Output"]);
});

test("background command opens a read-only log, matches the owner and fetches a final window", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1450,height:1100});
  await app.press("id:connect");
  await app.press("id:tasks");
  expect(app.layout("id:summary-card")).not.toBeNull();
  await app.press("id:summary-shell-job-1");
  await app.wait(80);
  expect(app.texts()).toContain("Building…");
  expect(app.layout("id:composer-input")).toBeNull();
  await app.press("id:shell-done");
  await app.wait(80);
  expect(app.texts()).toContain("Building…\nReady!");
  await app.wait(1250);
  expect(app.texts()).toContain("Building…\nReady!");
  await app.press("id:shell-parent");
  expect(app.layout("id:composer-input")).not.toBeNull();
});

test("summary agents match a later child session without duplicating the delegation", () => {
  const {store,relay,summary} = connectedStore();
  store.draftMode.set(false);
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:1,
    event:{kind:"tool_call",data:{toolCallId:"runner",name:"Agent",input:{description:"Check files",prompt:"Review"}}}});
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:2,
    event:{kind:"subagent",data:{toolCallId:"runner",subagentId:"agent",background:true,status:"running",totalTokens:387}}});
  const child = {...summary,sessionId:"child",parentSessionId:"chat",parentToolCallId:"runner"};
  relay.emit({type:"session.list.result",sourceMachineId:"b",sessions:[{...child,machineId:"b",sessionId:"other"}]});
  const rows = ()=>store.activeTranscriptDisplay().delegations(store.activeSessionSubagents());
  expect(rows()[0]?.sessionId).toBeUndefined();
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[summary,child]});
  expect(rows().length).toBe(1);
  expect(rows()[0]?.sessionId).toBe("child");
  expect(rows()[0]?.tokens).toBe(387);
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:3,
    event:{kind:"status",data:{phase:"exited"}}});
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[summary,child]});
  expect(rows()[0]?.status).toBe("cancelled");
});

test("attachment paths resolve at drive roots without interpreting names as line numbers",()=>{
  expect(mediaPath("spec #42","/")).toBe("/spec #42");
  expect(mediaPath("spec #42","C:\\")).toBe("C:/spec #42");
  expect(mediaPath("D:foo","C:/work")).toBeUndefined();
  expect(mediaPath("../foo","C:/")).toBeUndefined();
});

test("attachment-only messages show retained files, paths and reasons without printing bytes",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1250,height:970});
  await app.press("id:connect");
  await app.press("id:attached");
  expect(app.texts()).toContain("attachment.pdf");
  expect(app.texts()).toContain("notes.txt");
  expect(app.texts()).toContain("loss.png — too large to keep in the archive");
  expect(app.texts().join(" ").includes("bad.txt")).toBe(false);
  expect(app.texts().join(" ").includes("YQ==")).toBe(false);
  await app.hover("id:attached-user-u-2-0");
  await app.waitUntil(()=>app.texts().includes("application/pdf · 1 B"));
  await app.press("id:attached-user-u-2-1");
  await app.waitUntil(()=>app.layout("id:attached-user-u-2-1")===null && app.texts().includes("notes.txt"));
});

test("provider working follows turn edges across tools and ignores dead or unrelated sessions",()=>{
  const {store,relay,roster}=connectedStore();
  let seq=0;
  function emit(kind:string,data:object) {
    relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",seq:++seq,event:{kind,data}});
    roster();
  }
  const working=()=>store.providerWorking("relay","a","codex");
  emit("user_message",{text:"check"});
  expect(working()).toBe(false);
  emit("state_update",{state:"running"});
  emit("tool_call",{name:"Bash",toolCallId:"test",input:{command:"pwd"}});
  emit("tool_result",{toolCallId:"test",output:"/repo"});
  expect(working()).toBe(true);
  expect(store.providerWorking("local","a","codex")).toBe(false);
  expect(store.providerWorking("relay","a","claude")).toBe(false);
  expect(store.providerWorking("relay","b","codex")).toBe(false);
  emit("state_update",{state:"requires_action"});
  expect(working()).toBe(false);
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",seq:0,event:{kind:"state_update",data:{state:"running"}}});
  roster();
  expect(working()).toBe(false);
  emit("state_update",{state:"running"});
  roster({state:"dead"});
  expect(working()).toBe(false);
});

test("delegation row opens a late child beside the chat without folding the input",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1250,height:970});
  await app.press("id:delegate");
  await app.press("id:tool-toggle-tc-3");
  expect(app.texts().join(" ")).toContain("Check the return value");
  expect(app.layout("id:tool-subagent-open-tc-3")).toBeNull();
  await app.press("id:delegate-child");
  await app.hover("id:tool-subagent-open-tc-3");
  await app.waitUntil(()=>app.texts().some(text=>text.includes("Open subagent “Review patch” in a panel")));
  await app.press("id:tool-subagent-open-tc-3");
  await app.waitFor("id:ref-tab-subagent:reviewer");
  await app.press("id:ref-close-subagent:reviewer");
  expect(app.texts().join(" ")).toContain("Check the return value");
});

test("child tab addresses the parent, uses the correct ids and revokes controls on observer change",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1250,height:970});
  for (const id of ["delegate","child-active","delegate-child","tool-subagent-open-tc-3"]) await app.press("id:"+id);
  await app.press("id:subagent-refresh");
  expect(app.texts()).toContain("attach:reviewer");
  await app.type("id:subagent-input","  check output  ");
  await app.press("id:subagent-input-send");
  expect(app.texts()).toContain("input:fixture:reader:check output");
  await app.press("id:subagent-background");
  expect(app.texts()).toContain("background:fixture:review:");
  await app.press("id:subagent-stop");
  expect(app.texts()).toContain("stop:fixture:reader");
  await app.press("id:child-observe");
  for (const id of ["subagent-input","subagent-stop","subagent-background"]) expect(app.layout("id:"+id)).toBeNull();
  expect(app.layout("id:subagent-read-only")!==null).toBe(true);
});

test("child tab asks the parent with the provider's child ID and retains unsent text",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1250,height:970});
  await app.press("id:delegate");
  await app.press("id:child-active");
  await app.type("id:composer-input","Keep this note");
  await app.press("id:delegate-child");
  await app.press("id:tool-subagent-open-tc-3");
  await app.press("id:subagent-ask");
  expect(app.value("id:composer-input")).toContain("Please use send_input");
  expect(app.value("id:composer-input")).toContain("(id: reader) this message:\n\nKeep this note");
});

test("summary remembers narrow and wide choices across resizes without moving the conversation",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1500,height:1100});
  await app.press("id:connect");
  const card=()=>app.layout("id:summary-card");
  const composer=()=>app.layout("id:composer-input")!;
  const centered=composer();
  expect(card()!.width).toBe(288);
  await app.setViewport(1144,1100);
  const grouped=composer();
  expect(grouped.x).toBeLessThan(centered.x);
  await app.press("id:summary-close-btn");
  expect(card()).toBeNull();
  expect(composer().x).toBe(grouped.x);
  await app.setViewport(1143,1100);
  expect(card()).toBeNull();
  await app.press("id:summary-toggle-btn");
  expect(card()).not.toBeNull();
  await app.keyboard.press("escape");
  expect(card()).toBeNull();
  await app.keyboard.press("enter");
  expect(card()).not.toBeNull();
  await app.setViewport(1500,1100);
  expect(card()).toBeNull();
  expect(composer().x).toBe(centered.x);
  await app.press("id:summary-toggle-btn");
  await app.setViewport(1143,1100);
  expect(card()).not.toBeNull();
  await app.press("id:connect");
  expect(card()).toBeNull();
  await app.setViewport(1144,1100);
  expect(card()).not.toBeNull();
});

test("summary retains the other mode when closing the card before settings load",async()=>{
  let saved="";
  const settings=createSettingsStore(undefined,async data=>{saved=data;});
  const loading=settings.load(async()=>JSON.stringify({summaryCard:{wide:true,narrow:true}}));
  settings.setSummaryOpen("wide",false);
  await loading;
  expect(normalizeSettings(JSON.parse(saved)).summaryCard).toEqual({wide:false,narrow:true});
  settings.setSummaryOpen("narrow",false);
  expect(normalizeSettings(JSON.parse(saved)).summaryCard).toEqual({wide:false,narrow:false});
});

test("summary opens the saved narrow popover independently of the wide setting",async()=>{
  expect(normalizeSettings({summaryCardDefaultOpen:true}).summaryCard).toEqual({wide:true,narrow:true});
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1050,height:1100,
    storage:{"kax.settings.v1":JSON.stringify({summaryCard:{wide:false,narrow:true}})}});
  expect(app.layout("id:summary-card")).not.toBeNull();
  await app.press("id:summary-toggle-btn");
  expect(app.layout("id:summary-card")).toBeNull();
});

test("summary agents include live delegations before child sessions arrive and separate running from completed", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1450,height:1050});
  await app.press("id:delegations");
  expect(app.layout("id:summary-card")).not.toBeNull();
  expect(app.texts()).toContain("Inspecting part 2");
  expect(app.texts()).toContain("102 tokens");
  expect(app.texts()).toContain("1 more running agent");
  await app.press("id:summary-subagents-more-running");
  expect(app.texts()).toContain("107 tokens");
  expect(app.texts()).toContain("101 tokens");
  await app.press("id:summary-close-btn");
  await app.press("id:summary-toggle-btn");
  expect(app.texts()).toContain("107 tokens");
});

test("summary sections hide empty lists, remember folds and link sources to the MCP panel", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1450,height:1100});
  expect(app.layout("id:summary-card")).not.toBeNull();
  expect(app.texts()).toContain("Core");
  expect(app.texts()).toContain("No files written yet");
  expect(app.layout("id:summary-plan")).toBeNull();
  expect(app.layout("id:summary-subagents")).toBeNull();
  await app.press("id:plan");
  await app.press("id:summary-plan");
  await app.press("id:summary-core");
  expect(app.layout("id:summary-outputs")).toBeNull();
  await app.press("id:summary-close-btn");
  await app.press("id:summary-toggle-btn");
  expect(app.layout("id:summary-outputs")).toBeNull();
  await app.press("id:summary-core");
  expect(app.layout("id:summary-plan-body")).toBeNull();
  await app.press("id:tasks");
  expect(app.texts()).toContain("Background commands");
  await app.press("id:mcp");
  await app.press("id:summary-source-Tracker");
  expect(app.layout("id:mcp-panel")).not.toBeNull();
});

test("summary sections honor startup preferences and reveal more than five outputs", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1450,height:1100,
    storage:{"kax.settings.v1":JSON.stringify({summaryCardDefaultOpen:true,summaryFolds:{outputs:true}})}});
  expect(app.layout("id:summary-card")).not.toBeNull();
  await app.press("id:patch");
  await app.press("id:many");
  expect(app.layout("id:summary-more-outputs")).toBeNull();
  await app.press("id:summary-outputs");
  await app.press("id:summary-more-outputs");
  expect(app.texts()).toContain("Show fewer");
  await app.press("id:summary-more-outputs");
  expect(app.texts().includes("Show fewer")).toBe(false);
});

test("summary sections open completed edits in session Review", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1450,height:1000});
  expect(app.layout("id:summary-card")).not.toBeNull();
  await app.press("id:edit");
  await app.press("id:apply-edit");
  await app.press("id:summary-output-/repo/header.ts");
  expect(app.layout("id:review-scope")).not.toBeNull();
});

test("cleanup warning offers a copy, allows retry after refusal and remembers dismissal", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1000,height:900});
  expect(app.layout("id:cleanup-threat-hint")).toBeNull();
  await app.press("id:cleanup");
  expect(app.texts()).toContain("Claude will delete this transcript in 1 day — keep a copy?");
  await app.press("id:cleanup-threat-keep-copy");
  expect(app.texts()).toContain("Saving copy…");
  await app.press("id:copy-failed");
  expect(app.texts()).toContain("Vault unavailable");
  await app.press("id:cleanup-threat-keep-copy");
  expect(app.texts()).toContain("Saving copy…");
  await app.press("id:cleanup-threat-dismiss");
  await app.press("id:cleanup");
  expect(app.layout("id:cleanup-threat-hint")).toBeNull();
});

test("cleanup warning binds copy requests to a writable, resting chat on its own machine", () => {
  const {store,calls,relay,roster} = connectedStore();
  store.draftMode.set(false);
  const risk = {vendor:"claude",cleanupThreat:{daysLeft:0}};
  roster(risk);
  expect(store.cleanupHint()).toBeNull();
  roster({...risk,state:"dead"});
  const key = store.cleanupHint()!.key;
  store.shared.permissions.set({a:"read"});
  store.keepCopy(key);
  expect(calls.length).toBe(0);
  store.shared.permissions.set({a:"write"});
  relay.emit({type:"session.list.result",sourceMachineId:"b",sessions:[
    {...risk,sessionId:"chat",machineId:"b",state:"dead",cwd:"/repo",lastSeq:0}]});
  store.keepCopy(key);
  expect(calls.length).toBe(0);
  relay.emit({type:"session.list.result",sourceMachineId:"b",sessions:[]});
  store.keepCopy(key);
  store.keepCopy(key);
  expect(calls).toEqual(["relay:copy:chat"]);
  relay.emit({type:"session.event",sourceMachineId:"b",sessionId:"chat",requestId:"copy-1",
    seq:-1,event:{kind:"error",data:{message:"Another machine"}}});
  expect(store.cleanupHint()?.pending).toBe(true);
  roster({vendor:"claude",state:"dead"});
  expect(store.cleanupHint()).toBeNull();
  store.keepCopy(key);
  expect(calls.length).toBe(1);
});

test("session loop cannot be revived by replaying the first event after it is cleared", () => {
  const loop = (seq:number,status:string) => ({type:"session.event" as const,seq,sessionId:"chat",ts:"",event:{kind:"loop",
    data:{status,source:"kax",prompt:"Check",schedule:{mode:"interval",everySeconds:60}}}});
  const started = reduceSessionEvent(emptyTranscriptState(),loop(0,"active"));
  expect(started.loop?.status).toBe("active");
  const finished = reduceSessionEvent(started,loop(1,"cleared"));
  expect(reduceSessionEvent(finished,loop(0,"active")).loop?.status).toBe("cleared");
});

test("session loop command and Summary controls reflect daemon status and preserve the schedule", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1500,height:900});
  await app.press("id:loops");
  expect(app.layout("id:summary-loop")).toBeNull();
  await app.paste("id:composer-input",{text:"/loop 2h Check packages"});
  await app.press("id:send-btn");
  expect(app.texts()).toContain("every 2h · fired 2/5× · set by Alex");
  expect(app.texts()).toContain("— Check packages");
  await app.press("id:loop-pause");
  await app.press("id:loop-resume");
  await app.press("id:loop-fold");
  expect(app.layout("id:summary-loop")).toBeNull();
  await app.press("id:loop-stop");
  expect(app.layout("id:summary-loop")).toBeNull();
  await app.press("id:loop-fold");
  expect(app.texts()).toContain("— Check packages");
  expect(app.layout("id:loop-pause")).toBeNull();
  expect(app.layout("id:loop-stop")).toBeNull();
});

test("session loop from a vendor shows cadence without controls", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1000,height:900});
  await app.press("id:connect");
  await app.press("id:vendor-loop");
  const card = app.layout("id:summary-card")!;
  const body = app.layout("id:summary-loop")!;
  expect(card.y+card.height).toBeGreaterThan(body.y+body.height);
  expect(app.texts()).toContain("self-paced, next in 1m 5s · fired 1×");
  expect(app.layout("id:loop-pause")).toBeNull();
  expect(app.layout("id:loop-stop")).toBeNull();
});

test("screen control follows the newest open parent call, then clears on idle", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1000,height:900});
  expect(app.layout("id:screen-control")).toBeNull();
  await app.press("id:screen");
  expect(app.texts()).toContain("Using this machine's screen — scroll");
  await app.press("id:screen-result");
  expect(app.texts()).toContain("Using this machine's screen — click");
  await app.press("id:screen-idle");
  expect(app.layout("id:screen-control")).toBeNull();
});

test("background tasks honor a changed stall threshold without waiting for another event", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1000,height:900});
  await app.press("id:quiet");
  expect(app.texts()).toContain("Logo — no update for 11 min");
  await app.press("id:never");
  expect(app.texts()).toContain("Background tasks: 1 running");
});

test("background tasks show shell and plugin activity, fold, and remove settled jobs at the next message", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1000,height:900});
  expect(app.layout("id:background-tasks")).toBeNull();
  await app.press("id:tasks");
  expect(app.texts()).toContain("Background tasks: 1 running · 1 done");
  expect(app.texts()).toContain("App icon");
  await app.press("id:background-tasks");
  expect(app.layout("id:task-rows")).toBeNull();
  expect(app.accessibility("id:background-tasks")?.expanded).toBe(false);
  await app.press("id:next-task");
  expect(app.texts()).toContain("Background tasks: 1 running");
  expect(app.layout("id:task-rows")).toBeNull();
  await app.press("id:background-tasks");
  await app.press("id:running-long");
  expect(app.accessibility("id:background-tasks")?.expanded).toBe(true);
  expect(app.texts()).toContain("バックグラウンドタスク: 実行中 1 件");
  expect(app.texts()).toContain("シェル");
  expect(app.texts()).toContain("Start dev server");
});

test("held mentions offer people from presence and explain the recipient before submission", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1000,height:780});
  await app.press("id:viewers");
  await app.paste("id:composer-input",{text:"Please check @Sa"});
  await app.press("id:mention-person-sam");
  expect(app.texts()).toContain("This goes to the people you named, not to the agent.");
  expect(app.layout("id:inline-mention-menu")).toBeNull();
});

test("held mentions are sent only after picking a person and survive refusal and resend", async () => {
  const {store,relay,recipients} = connectedStore();
  store.draftMode.set(false);
  store.relayUrl.set("https://home.example");
  relay.emit({type:"presence",sessionId:"chat",sourceMachineId:"a",viewers:[{name:"Sam",userId:"sam"}]});
  store.composerDraft.set("📂 @Sa");
  store.pickPerson("sam");
  expect(store.composerDraft()).toBe("📂 @Sam ");
  await store.sendMessage();
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",seq:1,requestId:"input-1",
    event:{kind:"error",data:{message:"not sent"}}});
  store.resendFailed();
  await store.sendMessage("📂 @Sam");
  const recipient = {userId:"sam",name:"Sam",relayUrl:"https://home.example",start:2,len:4};
  expect(recipients).toEqual([[recipient],[recipient],[]]);
  store.composerDraft.set("Review @Sa");
  store.pickPerson("sam");
  store.composerDraft.set("Review ");
  store.composerDraft.set("Review @Sam");
  expect(store.draftMentions().length).toBe(0);
  store.relayUrl.set("https://another.example");
  expect(store.people().directory.has("sam")).toBe(false);
});

test("held mentions resolve current names only in the sending namespace and keep foreign profiles distinct", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1000,height:780});
  await app.press("id:viewers");
  await app.press("id:held");
  expect(app.texts()).toContain("@Sam Taylor");
  expect(app.texts()).toContain("@Lee");
  expect(app.texts()).toContain("Waiting for a reply - the agent has not been sent this.");
  await app.press("id:mention-linked-sam");
  expect(app.texts()).toContain("Collaborator");
  expect(app.texts()).toContain("2 chats");
  expect(app.texts()).toContain("relay-verified");
  expect(app.layout("id:viewer-access")).toBeNull();
  await app.keyboard.press("escape");
  await app.press("id:mention-foreign-sam");
  expect(app.texts().includes("Collaborator")).toBe(false);
  expect(app.texts().includes("2 chats")).toBe(false);
  expect(app.texts().includes("relay-verified")).toBe(false);
  expect(app.texts()).toContain("This person is not in this relay, so only the name they were mentioned under is known.");
  expect(app.layout("id:viewer-access")).toBeNull();
});

test("session profiles immediately show my first upload without refetching peers",async()=>{
  const {store,relay}=connectedStore();
  const a={accountId:"one",relayUrl:"https://example.invalid",userId:"me",displayName:"Alex",signedOut:false,hasSecretKey:true};
  store.relayUrl.set(a.relayUrl);
  store.relayAccountId.set(a.accountId);
  store.relayAccounts.set([a]);
  store.draftMode.set(false);
  let reads=0;
  Object.assign(relay,{viewerPicture:async()=>String(++reads),
    accountPicture:async(_id:string,_url:string,_user:string,action:string)=>action==="select"?"new":""});
  expect(await store.viewerPicture("peer","v1")).toBe("1");
  const editor=store.pictureEditor(a);
  await editor.run("select");
  expect(store.viewerOverride("me",undefined)).toBe("new");
  expect(await store.viewerPicture("peer","v1")).toBe("1");
  await editor.run("remove");
  expect(store.viewerOverride("me",undefined)).toBe("");
});

test("workspace member profiles follow the relay account without a selected chat",async()=>{
  const {store,relay}=connectedStore();
  store.relayUrl.set("https://example.invalid");
  store.relayAccountId.set("one");
  relay.emit({type:"presence",sessionId:"chat",sourceMachineId:"a",viewers:[{name:"Sam",userId:"sam"}]});
  store.selectedSessionId.set(null);
  expect(store.people().directory.has("sam")).toBe(false);
  expect(store.relayPeople().online.has("sam")).toBe(true);
  expect(store.viewerId("relay")).toBe("me");
  Object.assign(relay,{viewerPicture:async()=>"picture"});
  expect(await store.viewerPicture("sam","v1")).toBe("");
  expect(await store.viewerPicture("sam","v1","relay")).toBe("picture");
  store.relayAccountId.set("two");
  expect(store.relayPeople().directory.has("sam")).toBe(false);
});

test("session profiles discard delayed avatar responses on an account switch",async()=>{
  const {store,relay}=connectedStore();
  store.relayUrl.set("https://example.invalid");
  store.relayAccountId.set("one");
  store.draftMode.set(false);
  const urls:string[]=[];
  Object.assign(relay,{viewerPicture:async(url:string,user:string,id:string,version:string)=>{
    urls.push([url,user,id,version].join("|"));return "picture";
  }});
  const pending=store.viewerPicture("sam","v1");
  store.relayAccountId.set("two");
  expect(await pending).toBe("");
  expect(await store.viewerPicture("sam","v1")).toBe("picture");
  expect(urls.length).toBe(2);
});

test("session profiles display verification, access and outstanding mentions on click", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1080,height:720});
  await app.press("id:viewers");
  await app.press("id:viewer-sam");
  expect(app.texts()).toContain("Sam Taylor");
  expect(app.texts()).toContain("relay-verified");
  expect(app.texts()).toContain("2 chats");
  await app.press("id:viewer-access");
  expect(app.texts()).toContain("Observer");
  await app.press("id:grant-observer");
  expect(app.texts()).toContain("Requested observer for sam");
});

test("session profiles remain accessible behind the additional viewer count", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:1080,height:720});
  await app.press("id:viewers");
  await app.press("id:more-viewers");
  await app.press("id:viewer-pat");
  expect(app.texts()).toContain("pat");
  expect(app.texts()).toContain("Observer");
});

test("session profiles grant only to another current viewer and reject cross-machine presence", () => {
  const {store,calls,relay} = connectedStore();
  store.draftMode.set(false);
  const me = {userId:"me",name:"Li",role:"owner"};
  const other = {userId:"peer",name:"Sam",verified:true,role:"observer"};
  const present = {type:"presence",sessionId:"chat",sourceMachineId:"a",viewers:[me,other]};
  relay.emit(present);
  relay.emit({...present,sourceMachineId:"b",viewers:[{...me,role:"observer"}]});
  expect(store.activeViewers().length).toBe(2);
  expect(store.composerBlock()).toBeNull();
  const peer = store.activeViewers()[1];
  store.grantViewerRole(store.activeViewers()[0],"observer");
  store.grantViewerRole(peer,"collaborator");
  expect(store.activeViewers()[1].role).toBe("observer");
  relay.emit({...present,viewers:[{...me,role:"collaborator"},other]});
  store.grantViewerRole(store.activeViewers()[1],"owner");
  relay.emit({...present,viewers:[me]});
  store.grantViewerRole(peer,"owner");
  expect(calls).toEqual(["relay:chat:peer:collaborator"]);
});

test("sidebar mentions follow each row's machine and relay account while a local draft is open",()=>{
  const {store,relay,summary}=connectedStore();
  store.remoteMachines.update(ms=>[...ms,{...ms[0],machineId:"b"}]);
  store.openNewChatDraft("/local","local",undefined,"local");
  const chat={...summary,origin:"relay" as const};
  const event={type:"mention.state",sessionId:chat.sessionId,sourceMachineId:"a",pending:{peer:8,me:2}};
  relay.emit(event);
  relay.emit({...event,sourceMachineId:"b",pending:{me:4}});
  expect(store.sessionMentions(chat)).toBe(2);
  expect(store.sessionMentions({...chat,machineId:"b"})).toBe(4);
  expect(store.sessionMentions({...chat,origin:"local"})).toBe(0);
  relay.emit({...event,pending:{}});
  expect(store.sessionMentions(chat)).toBe(0);
  store.relayAccountId.set("different-account");
  expect(store.sessionMentions({...chat,machineId:"b"})).toBe(0);
  relay.emit({...event,sourceMachineId:"b",pending:{me:1}});
  expect(store.sessionMentions({...chat,machineId:"b"})).toBe(1);
  store.relayUrl.set("https://elsewhere.example");
  expect(store.sessionMentions({...chat,machineId:"b"})).toBe(0);
});

test("session profiles drop removed mention counts and guard ambiguous relay grants", () => {
  const {store,relay,summary,roster,calls} = connectedStore();
  store.draftMode.set(false);
  const list = {type:"session.list.result",sourceMachineId:"a",sessions:[summary,{...summary,sessionId:"two"}]};
  relay.emit(list);
  for (const s of list.sessions) relay.emit({type:"mention.state",sourceMachineId:"a",sessionId:s.sessionId,pending:{peer:2}});
  expect(store.viewerOwed("peer")).toBe(4);
  roster();
  expect(store.viewerOwed("peer")).toBe(2);
  relay.emit({type:"presence",sourceMachineId:"a",sessionId:"chat",viewers:[
    {name:"Me",userId:"me",role:"owner"},{name:"Taylor",userId:"peer",verified:false}]});
  relay.emit({...list,sourceMachineId:"b",sessions:[{...summary,machineId:"b"}]});
  store.grantViewerRole(store.activeViewers()[1],"owner");
  expect(calls.length).toBe(0);
});

test("MCP status appears only after a report and opens the session server list", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:900,height:720});
  expect(app.layout("id:mcp-strip")).toBeNull();
  await app.press("id:mcp");
  await app.press("id:mcp-strip");
  expect(app.texts()).toContain("1 MCP server connected · 1 failed · 1 starting");
  expect(app.texts()).toContain("Could not reach the server.");
  expect(app.texts()).toContain("4 tools");
});

test("MCP status keeps the newest full roster, confirms restart and scopes pending checks", () => {
  const {store,relay,calls,roster} = connectedStore();
  store.draftMode.set(false);
  const emit = (seq:number,servers:unknown,vendor="codex")=>{
    relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq,event:{kind:"mcp_status",data:{servers}}});
    roster({vendor});
  };
  expect(store.mcp.status()).toBeUndefined();
  emit(1,[{name:"ready",status:"connected"},{name:"broken",status:"failed"}]);
  store.openMcp();
  store.openMcp();
  expect(store.referenceState().tabs.length).toBe(1);
  expect(store.mcp.rows()[0].name).toBe("broken");
  store.mcp.ask("broken");
  emit(2,null);
  store.mcp.ask("ready");
  expect(store.mcp.pending()).toBe("broken");
  emit(3,[{name:"ready",status:"needs-auth"}],"claude");
  store.mcp.ask("ready");
  expect(store.mcp.confirming()).toBe("ready");
  store.selectedSessionId.set(null);
  store.selectedSessionId.set("chat");
  expect(store.mcp.confirming()).toBeNull();
  store.mcp.ask("ready");
  store.shared.permissions.set({a:"read"});
  store.mcp.confirm();
  expect(calls).toEqual(["relay:chat:refresh"]);
  store.shared.permissions.set({a:"write"});
  store.mcp.ask("ready");
  store.mcp.confirm();
  store.mcp.confirm();
  expect(calls).toEqual(["relay:chat:refresh","relay:chat:restart"]);
  emit(4,[],"claude");
  expect(store.mcp.status()?.servers.length).toBe(0);
  expect(store.mcp.pending()).toBeNull();
});

test("MCP status tab follows the active chat without being restored after closing it", () => {
  const {store,relay,summary} = connectedStore();
  store.draftMode.set(false);
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[summary,{...summary,sessionId:"second"}]});
  store.openMcp();
  store.selectSession("second");
  expect(store.activeReferenceTab()?.kind).toBe("mcp");
  store.closeTab("mcp");
  store.selectSession("chat");
  expect(store.referenceState().tabs.length).toBe(0);
});

test("live model list leaves all model options with one Tab",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:900,height:720});
  await app.press("id:models");
  await app.press("id:composer-model-btn");
  await app.press("id:effort-models");
  await app.keyboard.press("home");
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  expect(app.layout("id:model-rebind-confirm")).toBeNull();
  expect(app.layout("id:composer-model-btn")).not.toBeNull();
});

test("model changes share a cancellable restart prompt for the picker and slash command", async () => {
  const app = await open("./ToolRun.fixture.tsx",{platform:"windows",width:900,height:720});
  await app.press("id:models");
  await app.press("id:composer-model-btn");
  await app.press("id:effort-models");
  await app.press("id:composer-model-next");
  expect(app.texts()).toContain("Switch model and restart agent?");
  await app.keyboard.press("escape");
  expect(app.layout("id:model-rebind-confirm")).toBeNull();
  await app.paste("id:composer-input",{text:"/model"});
  await app.press("id:send-btn");
  await app.press("id:effort-models");
  await app.press("id:composer-model-next");
  await app.press("id:model-rebind-cancel");
  await app.paste("id:composer-input",{text:"/model next"});
  await app.press("id:send-btn");
  expect(app.texts().includes("Confirmed: next")).toBe(false);
  await app.press("id:model-rebind-confirm");
  expect(app.texts()).toContain("Confirmed: next");
});

test("model changes confirm live restarts, preserve resting choices and never interrupt a buffered turn", () => {
  const {store,calls,relay,roster} = connectedStore();
  store.draftMode.set(false);
  roster({model:"current"});
  store.setSessionModel("current");
  store.setSessionModel("new");
  expect(calls.length).toBe(0);
  expect(store.modelRebind()?.id).toBe("new");
  store.confirmModelRebind();
  expect(calls).toEqual(["relay:rebind:chat:new"]);
  roster({vendor:"gemini",model:"other"});
  store.setSessionModel("new");
  roster({vendor:"gemini",model:"other",state:"dead"});
  store.confirmModelRebind();
  roster({vendor:"claude"});
  store.setSessionModel("instant");
  roster({vendor:"codex"});
  store.setSessionModel("different");
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:1,
    event:{kind:"state_update",data:{state:"running"}}});
  store.confirmModelRebind();
  expect(calls).toEqual(["relay:rebind:chat:new","relay:model","relay:model"]);
  expect(store.workspaceNotice()).toBe("Wait for the current turn to finish before changing the model.");
});

test("model changes abandon confirmations on session or role changes", () => {
  const {store,calls} = connectedStore();
  store.draftMode.set(false);
  store.setSessionModel("next");
  store.shared.permissions.set({a:"read"});
  store.shared.permissions.set({a:"write"});
  store.confirmModelRebind();
  store.setSessionModel("other");
  store.selectedSessionId.set(null);
  store.selectedSessionId.set("chat");
  store.confirmModelRebind();
  expect(calls).toEqual([]);
});

test("model picker can withdraw an in-flight switch and ignores repeated picks of the recorded id",()=>{
  const {store,relay,calls,roster}=connectedStore();
  store.draftMode.set(false);
  roster({vendor:"claude",tracked:true,model:"default"});
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",seq:1,
    event:{kind:"status",data:{phase:"session_metadata",model:"current"}}});
  store.setSessionModel("current");
  expect(calls).toEqual([]);
  store.setSessionModel("next");
  store.setSessionModel("current");
  store.setSessionModel("current");
  expect(calls).toEqual(["relay:model","relay:model"]);
  store.setSessionModel("next");
  roster({vendor:"claude",tracked:true,model:"next"});
  roster({vendor:"claude",tracked:true,model:"default"});
  store.setSessionModel("current");
  expect(calls.length).toBe(3);
  store.setSessionModel("next");
  expect(calls.length).toBe(4);
});

test("model changes allow retry after refusal and protect unavailable pickers", () => {
  const {store,relay,calls,roster} = connectedStore();
  store.draftMode.set(false);
  store.composerDraft.set("/model");
  expect(store.openModelPicker()).toBe(false);
  expect(store.composerDraft()).toBe("/model");
  roster({vendor:"claude",tracked:true});
  store.setSessionModel("next");
  store.setSessionModel("next");
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",seq:1,
    event:{kind:"error",data:{message:"switch failed"}}});
  store.setSessionModel("next");
  expect(calls).toEqual(["relay:model","relay:model"]);
});

test("waiting messages attribute everyone's text and only offer removal on your own", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 900, height: 720 });
  expect(app.layout("id:queue-strip")).toBeNull();
  await app.press("id:queue");
  expect(app.texts()).toContain("Taylor");
  expect(app.texts()).toContain("Review the changes "+"📚".repeat(120)+"…");
  expect(app.layout("id:queue-remove-one")!.hidden).toBe(false);
  expect(app.layout("id:queue-remove-two")).toBeNull();
  await app.press("id:queue-toggle-one");
  expect(app.texts()).toContain("Review the changes\n"+"📚".repeat(130));
});

test("waiting messages follow their machine, owner, turn and current agent capabilities", () => {
  const {store,relay,calls,roster} = connectedStore();
  store.draftMode.set(false);
  const mine = {id:"a1",name:"Alex",userId:"me",text:"Hi",at:new Date().toISOString()};
  const theirs = {...mine,id:"b1",userId:"other"};
  const state = {type:"queue.state",sourceMachineId:"a",sessionId:"chat",entries:[mine,theirs]};
  const commands = {type:"session.commands",sourceMachineId:"a",sessionId:"chat",commands:[],canSteer:true};
  relay.emit({...state,sourceMachineId:"b"});
  const queue = store.queue;
  expect(queue.entries().length).toBe(0);
  relay.emit(state);
  const first = queue.entries()[0];
  queue.act("remove",queue.entries()[1]);
  queue.act("steer",first);
  relay.emit(commands);
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:1,
    event:{kind:"state_update",data:{state:"running"}}});
  queue.act("steer",first);
  relay.emit({...state,entries:[{...mine,steering:true},theirs]});
  queue.act("remove",first);
  queue.act("defer",queue.entries()[0]);
  queue.act("clear");
  store.shared.permissions.set({a:"read"});
  expect(queue.entries().length).toBe(2);
  queue.act("flush");
  queue.act("remove",queue.entries()[0]);
  store.shared.permissions.set({a:"write"});
  queue.act("flush");
  relay.emit({...state,entries:[theirs]});
  queue.act("clear");
  expect(calls).toEqual(["relay:chat:steer:a1","relay:chat:defer:a1","relay:chat:clear:","relay:chat:flush:"]);
  roster({state:"dead"});
  expect(queue.entries().length).toBe(0);
});

test("waiting messages recover only my own words and reconcile held entries after reconnect", () => {
  const {store,relay} = connectedStore();
  store.draftMode.set(false);
  const mine = {id:"1",name:"Alex",userId:"me",text:"Check logs",at:new Date().toISOString()};
  const state = {type:"queue.state",sourceMachineId:"a",sessionId:"chat",entries:[
    mine,{...mine,id:"2",text:"generated",pluginOrigin:{pluginId:"org.plugin"}},
    {...mine,id:"3",text:"private",userId:"other"}]};
  relay.emit(state);
  store.relayState.set("disconnected");
  expect(store.queue.entries().length).toBe(0);
  expect(store.sendFailure()?.text).toBe("Check logs");
  store.relayState.set("connected");
  relay.emit(state);
  expect(store.sendFailure()).toBeNull();
});

test("waiting messages accept early advertisements, withdraw steer and keep successive recoveries", () => {
  const {store,local,relay,calls,summary} = connectedStore();
  const early = {type:"session.commands",sessionId:"desk",commands:[],canSteer:true};
  local.emit(early);
  local.emit({type:"session.list.result", sessions:[{...summary,sessionId:"desk",machineId:"desk"}]});
  store.selectedSessionId.set("desk");
  store.sendMessage("local");
  store.selectedSessionId.set("chat");
  store.draftMode.set(false);
  const ad = {...early,sessionId:"chat",sourceMachineId:"a"};
  relay.emit(ad);
  store.sendMessage("remote");
  relay.emit({...ad,canSteer:false});
  store.sendMessage("queued");
  expect(calls).toEqual(["local:steer:local","relay:steer:remote","relay:queued"]);
  for (const text of ["first","second"]) {
    relay.emit({type:"queue.state",sourceMachineId:"a",sessionId:"chat",
      entries:[{id:text,name:"Alex",userId:"me",text,at:new Date().toISOString()}]});
    store.relayState.set("disconnected");
    store.relayState.set("connected");
  }
  expect(store.sendFailure()?.text).toBe("first\n\nsecond");
});

test("context controls show zero usage and explain why an older reading remains visible", async () => {
  const app = await open("./ToolRun.fixture.tsx", { platform: "windows", width: 900, height: 720 });
  await app.press("id:connect");
  await app.press("id:context-controls");
  await app.wait(100);
  await app.press("id:context-refresh");
  await app.wait(100);
  expect(app.texts()).toContain("Connected apps · Weekly limit");
  expect(app.texts()).toContain("0% used");
  await app.press("id:context-refresh");
  await app.wait(100);
  expect(app.texts()).toContain("42.3% used");
  expect(app.texts()).toContain("Provider offline");
  expect(app.texts()).toContain("Last reading is stale. Refresh to check current limits.");
});

test("context controls correlate reads and keep the last measurement on refresh failure", () => {
  const {store,relay,calls,roster} = connectedStore();
  store.draftMode.set(false);
  const panel = store.contextControls;
  const result = (n:number, extras = {}) => relay.emit({type:"session.context.result",sourceMachineId:"a",
    sessionId:"chat",requestId:"ctx-"+n,ok:true,canCompact:true,canReadQuota:true,...extras});
  panel.open();
  result(1,{sourceMachineId:"other"});
  result(8);
  expect(panel.pending()).toBe("read");
  result(1,{ok:false,error:"offline"});
  expect(panel.error()).toBe("offline");
  panel.run("read");
  result(2);
  panel.run("quota");
  expect(panel.compact()).toBe(false);
  const quota = {available:true,measuredAt:new Date().toISOString(),windows:[{id:"plan",minutes:300,usedPercent:0}]};
  result(3,{quota});
  expect(panel.stale()).toBe(false);
  panel.run("quota");
  result(4,{ok:false,error:"provider error"});
  expect(panel.quota()).toEqual(quota);
  expect(panel.stale()).toBe(true);
  panel.run("compact");
  panel.run("compact");
  expect(panel.requested()).toBe(false);
  result(5);
  expect(panel.requested()).toBe(true);
  panel.run("quota");
  roster({model:"another"});
  result(6,{quota});
  expect(panel.visible()).toBe(false);
  expect(panel.quota()).toBeUndefined();
  expect(calls).toEqual(["relay:chat:read","relay:chat:read","relay:chat:quota","relay:chat:quota",
    "relay:chat:compact","relay:chat:quota"]);
});

test("context controls allow observer reads, block unsupported actions and flush a buffered busy turn", () => {
  const {store,relay,calls} = connectedStore();
  store.draftMode.set(false);
  const panel = store.contextControls;
  store.shared.permissions.set({a:"read"});
  panel.open();
  const result = {type:"session.context.result",sourceMachineId:"a",sessionId:"chat",
    requestId:"ctx-1",ok:true,canCompact:true,canReadQuota:true};
  relay.emit(result);
  panel.run("quota");
  panel.run("compact");
  store.shared.permissions.set({a:"write"});
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:1,
    event:{kind:"state_update",data:{state:"running"}}});
  panel.run("compact");
  panel.run("quota");
  relay.emit({...result,requestId:"ctx-2",canReadQuota:false,canCompact:false});
  panel.run("quota");
  expect(calls).toEqual(["relay:chat:read","relay:chat:quota"]);
  panel.close();
});

test("context controls send explicit slash compaction directly and drop disconnected replies", () => {
  const {store,relay,calls} = connectedStore();
  store.draftMode.set(false);
  const panel = store.contextControls;
  panel.compact();
  expect(calls).toEqual(["relay:chat:compact"]);
  store.relayState.set("disconnected");
  store.relayState.set("connected");
  relay.emit({type:"session.context.result",sourceMachineId:"a",sessionId:"chat",
    requestId:"ctx-1",ok:true,canCompact:true,canReadQuota:true});
  expect(panel.requested()).toBe(false);
  expect(panel.pending()).toBeUndefined();
  expect(panel.error()).toBe("Connection lost before the agent confirmed the request.");
  panel.close();
});

test("waiting agents route Stop to the running parent and reject stale or read-only reports", () => {
  const {store,relay,calls,roster} = connectedStore();
  store.draftMode.set(false);
  const report = (seq:number, status:string, canStop:boolean) => {
    relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq,
      event:{kind:"subagent",data:{subagentId:"agent1",background:true,status,canStop}}});
    roster({status:"running"});
  };
  report(1,"running",true);
  const before = store.activeTranscript().agents!.running[0];
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:2,
    event:{kind:"subagent",data:{subagentId:"sibling",background:true,status:"running"}}});
  store.stopSubagent(before);
  expect(calls).toEqual(["relay:chat:agent1"]);
  store.shared.permissions.set({a:"read"});
  store.stopSubagent(before);
  store.shared.permissions.set({a:"write"});
  report(3,"running",false);
  store.stopSubagent(before);
  report(4,"completed",true);
  store.stopSubagent(before);
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq:5,
    event:{kind:"status",data:{phase:"exited"}}});
  roster({status:"idle"});
  expect(store.activeTranscript().agents).toBeUndefined();
  expect(calls).toEqual(["relay:chat:agent1"]);
});

test("workspace chat list options distinguish live responses from replay on attached and occupied sessions", () => {
  const {store,relay,roster} = connectedStore();
  store.selectedSessionId.set(null);
  store.settings.set({...store.settings(),machineSessionViews:{
    a:{sort:"activity" as const,window:"7d" as const,groupBy:"project" as const,pageSize:10},
  }});
  const count = () => sessionList(store,{}).groups[0].sessions.length;
  const old = {lastSeq:1,modifiedAt:"2022-01-01T00:00:00Z"};
  const event = (seq:number, vendorTimestamp = false) => {
    relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",seq,ts:new Date().toISOString(),
      vendorTimestamp,event:{kind:"text",data:{text:"answer"}}});
    roster({...old,state:seq>2?"occupied":"alive"});
  };
  roster(old);
  event(1);
  expect(count()).toBe(0);
  event(2);
  expect(count()).toBe(1);
  roster({...old,state:"occupied"});
  event(3);
  expect(count()).toBe(0);
  event(4,true);
  expect(count()).toBe(1);
});

test("local import keeps unanswered paths available only for manual selection",()=>{
  const {store,local,calls}=connectedStore();
  const importableFolders=["/unknown","/repo"].map(path=>({name:path,path,sessionCount:1,lastActiveAt:""}));
  local.emit({type:"project.list.result",projects:[],importableFolders});
  local.emit({type:"project.vetFolders.result",machineId:"local",requestId:calls[0],folders:[{path:"/repo"}]});
  expect(store.importableFolders().map(f=>[f.path,!!f.caution])).toEqual([["/repo",false],["/unknown",true]]);
  expect(store.refusedFolders()).toEqual([]);
  expect(store.workspaceNotice()).toContain("Refresh");
});

test("vetting keeps refusal reasons out of the importable list, ignores stale answers and orders cautions last", () => {
  const {store,local,calls} = connectedStore();
  const importableFolders = ["/tmp","/home/test","/repo"].map(path=>({name:path,path,sessionCount:1,lastActiveAt:""}));
  const list = {type:"project.list.result",projects:[],importableFolders};
  local.emit(list);
  local.emit(list);
  const answer = {type:"project.vetFolders.result",machineId:"local",
    folders:[{path:"/tmp",caution:"temp"},{path:"/home/test",refusal:"home"},{path:"/repo"}]};
  local.emit({...answer,requestId:calls[0]});
  expect(store.importableFolders()).toEqual([]);
  local.emit({...answer,requestId:calls[1]});
  expect(store.importableFolders().map(f=>f.path)).toEqual(["/repo","/tmp"]);
  expect(store.refusedFolders()).toEqual([{path:"/home/test",refusal:"home"}]);
  expect(store.vetting()).toBe(false);
});

test("an unrelated local disconnect keeps the relay follow-up; shared targets require a checkout", () => {
  const {store,local} = connectedStore();
  store.shared.selected.set("shared");
  store.branch.open();
  expect(store.branch.targets().length).toBe(0);
  store.shared.selected.set("");
  store.branch.close();
  store.branch.open();
  store.branch.followUp.set("Keep me");
  local.emit({type:"nsh.connection",state:"disconnected"});
  expect(store.branch.followUp()).toBe("Keep me");
  expect(store.branch.valid()).toBe(true);
});

test("losing target access during export never forwards the transcript or falls back to local", () => {
  const {store,calls,relay} = connectedStore();
  store.remoteMachines.update(rows => [...rows,{machineId:"b",name:"Beta",online:true,capabilities:["codex"]}]);
  store.shared.permissions.set({a:"write",b:"write"});
  const b = store.branch;
  b.open();
  b.pickMachine("b");
  b.cwd.set("/repo");
  b.submit();
  store.shared.permissions.set({a:"write"});
  relay.emit({type:"session.branchExport.result",machineId:"a",sourceMachineId:"a",sessionId:"chat",
    requestId:"branch-1",seed:{text:"private"}});
  expect(calls).toEqual(["relay:export"]);
  expect(b.busy()).toBe(false);
  expect(b.valid()).toBe(false);
});

test("an unresolved message never widens to the whole chat", () => {
  const {store,calls} = connectedStore();
  store.branch.open({id:"synthetic",seq:2,kind:"assistant",text:"Unindexed",ts:""});
  store.branch.submit();
  expect(store.branch.error()).toContain("cannot be branched");
  expect(calls).toEqual([]);
});

test("question replies recheck the newest request, observer access and the owning machine before dispatch", async () => {
  const {store,relay,calls,roster} = connectedStore();
  store.draftMode.set(false);
  const flush = () => roster({status:"running"});
  const emit = (seq:number,kind:string,requestId:string) => relay.emit({type:"session.event",sourceMachineId:"a",
    sessionId:"chat",seq,event:{kind,data:{requestId,reason:"Expired",name:"Lee",origin:"local",outcome:"skipped"}}});
  const skip = {outcome:"skipped" as const,answers:[]};
  flush();
  emit(1,"agent_question","one");
  expect(await store.sendMessage("ordinary message")).toBe(false);
  const first = store.questionTarget();
  emit(2,"agent_question","two");
  store.answerQuestion(first,skip);
  const second = store.questionTarget();
  emit(3,"permission_withdrawn","two");
  store.answerQuestion(second,skip);
  expect(store.questionTarget()).toBe(first);
  relay.emit({type:"presence",sourceMachineId:"a",sessionId:"chat",viewers:[{userId:"me",role:"observer"}]});
  store.answerQuestion(first,skip);
  expect(calls).toEqual([]);
  relay.emit({type:"presence",sourceMachineId:"a",sessionId:"chat",viewers:[]});
  store.answerQuestion(first,skip);
  store.answerQuestion(first,skip);
  expect(calls).toEqual(["relay:a:chat:one"]);
  emit(4,"question_answered","one");
  flush();
  expect(store.question().withdrawal?.reason).toBe("Expired");
  expect(store.composerBlock()).toBe(null);
  emit(5,"question_answered","two");
  flush();
  expect(store.question().resolution?.local).toBe(true);
});

test("agent questions keep permissions visible, block composing, and send only the selected answers", async () => {
  const app = await open("./Occupied.fixture.tsx", {platform:"windows",width:1100,height:1000,clock:{}});
  await app.press("id:ask");
  await app.wait(40);
  expect(app.texts()).toContain("Ask is asking you");
  expect(app.texts()).toContain("Permission requested: Read");
  expect(app.enabled("id:composer-input")).toBe(false);
  expect(app.enabled("id:question-skip")).toBe(false);
  expect(app.enabled("id:question-send")).toBe(false);
  await app.wait(400);
  expect(app.enabled("id:question-skip")).toBe(true);
  await app.press("id:pick-target-a");
  await app.press("id:pick-target-b");
  await app.press("id:pick-extras-a");
  await app.press("id:pick-extras-b");
  await app.type("id:other-extras"," Else ");
  await app.type("id:question-notes"," Ready ");
  await app.press("id:observe");
  expect(app.enabled("id:composer-input")).toBe(false);
  await app.press("id:write");
  await app.press("id:question-send");
  expect(app.texts()).toContain('q:{"outcome":"answered","answers":[{"questionId":"target","optionIds":["b"]},{"questionId":"extras","optionIds":["a","b"],"other":"Else"}],"notes":"Ready"}');
  expect(app.enabled("id:question-send")).toBe(false);
  await app.wait(10001);
  await app.press("id:question-skip");
  expect(app.texts()).toContain('q:{"outcome":"skipped","answers":[]}');
});

test("Allow arms independently for the newest open prompt, Deny is immediate and both wait for the daemon", async () => {
  const app = await open("./Occupied.fixture.tsx", {platform:"windows",width:1100,height:850,clock:{}});
  await app.press("id:request-one");
  await app.wait(450);
  expect(app.enabled("id:approve-once-btn")).toBe(true);
  await app.press("id:request-two");
  await app.wait(40);
  expect(app.texts()).toContain("Permission requested: Edit");
  expect(app.enabled("id:approve-once-btn")).toBe(false);
  expect(app.enabled("id:deny-approval-btn")).toBe(true);
  expect(app.texts().includes("Allow for session")).toBe(false);
  await app.press("id:deny-approval-btn");
  expect(app.texts()).toContain("two:deny:once");
  expect(app.texts()).toContain("Sending…");
  expect(app.enabled("id:deny-approval-btn")).toBe(false);
  await app.wait(10001);
  expect(app.enabled("id:deny-approval-btn")).toBe(true);
  expect(app.texts()).toContain("two:deny:once");
  await app.press("id:withdraw-two");
  await app.wait(450);
  await app.press("id:approve-once-btn");
  expect(app.texts()).toContain("one:allow:once");
});

test("only the machine that owns a known chat can request or receive approval", () => {
  const {store,relay,calls,roster,summary} = connectedStore();
  store.draftMode.set(false);
  const prompt = (sourceMachineId:string,seq:number) => relay.emit({type:"session.event",sourceMachineId,
    sessionId:"chat",seq,event:{kind:"permission_request",data:{requestId:sourceMachineId,tool:"Read"}}});
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[]});
  prompt("b",1);
  roster({status:"running"});
  store.selectedSessionId.set("chat");
  store.draftMode.set(false);
  prompt("b",2);
  roster({status:"running"});
  expect(store.permissionTarget()).toBe(null);
  prompt("a",3);
  relay.emit({type:"session.list.result",sourceMachineId:"b",sessions:[{...summary,machineId:"b",status:"running"}]});
  store.decidePermission(store.permissionTarget(),"allow");
  expect(calls).toEqual(["relay:decide:a"]);
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[]});
  expect(store.activeSession()?.machineId).toBe("b");
  expect(store.permission().requestId).toBe("b");
  expect(store.permissionTarget()).toBe(null);
});

test("a pending withdrawal or a replacement request cannot inherit the last approval click", () => {
  const {store,relay,calls,roster} = connectedStore();
  store.draftMode.set(false);
  roster({status:"running"});
  const emit = (seq:number,kind:string,requestId:string) => relay.emit({type:"session.event",sourceMachineId:"a",
    sessionId:"chat",seq,event:{kind,data:{requestId,tool:"Edit",reason:"Expired"}}});
  emit(1,"permission_request","one");
  roster({status:"running"});
  const first = store.permissionTarget();
  emit(2,"permission_request","two");
  store.decidePermission(first,"allow");
  const second = store.permissionTarget();
  emit(3,"permission_withdrawn","two");
  store.decidePermission(second,"allow");
  expect(calls).toEqual([]);
  expect(store.permissionTarget()).toBe(first);
  emit(4,"permission_withdrawn","one");
  store.decidePermission(first,"allow");
  expect(store.permission().withdrawal?.reason).toBe("Expired");
  expect(calls).toEqual([]);
});

test("the branch header links back to the source chat in a registered folder", async () => {
  const app = await open("./Occupied.fixture.tsx", {platform:"windows",width:1280,height:720});
  await app.press("id:origin");
  expect(app.texts()).toContain("Branched from Original (claude to codex)");
  await app.press("id:open-branch-source");
  expect(app.texts()).toContain("Opened original");
});

test("resuming a switched chat requires confirmation, independent of its continuation", async () => {
  const app = await open("./Occupied.fixture.tsx", {platform:"windows",width:900,height:720});
  await app.press("id:suspend");
  expect(app.texts()).toContain("Suspended");
  await app.press("id:suspended-composer");
  await app.press("id:resume-cancel");
  expect(app.texts()).toContain("Idle");
  await app.press("id:suspended-composer");
  await app.press("id:resume-confirm");
  expect(app.texts()).toContain("Resume requested");
  expect(app.texts()).toContain("Suspended: provider switched. Click to resume this chat.");
});

test("a suspended source stays locked until the daemon clears that suspension", async () => {
  const {store,roster,relay,calls} = connectedStore();
  const suspension = {reason:"rewound",requestId:"old",targetVendor:"codex",at:"2026-01-01T00:00:00Z"};
  store.draftMode.set(false);
  roster({suspension,state:"dead"});
  store.composerDraft.set("save this");
  await store.sendMessage();
  expect(calls).toEqual([]);
  expect(store.composerDraft()).toBe("save this");
  const key = store.resumeKey();
  roster({suspension:{...suspension,requestId:"new"}});
  store.resumeSession(key);
  expect(calls).toEqual([]);
  const next = store.resumeKey();
  store.resumeSession(next);
  store.resumeSession(next);
  expect(calls).toEqual(["relay:resume:chat"]);
  expect(store.composerBlock()).toContain("rewind");
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"b",requestId:"resume-1",
    event:{kind:"error",data:{message:"Different machine"}}});
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",requestId:"other",
    event:{kind:"error",data:{message:"Different command"}}});
  expect(store.resuming()).toBe(true);
  expect(store.resumeError()).toBe("");
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",requestId:"resume-1",
    event:{kind:"error",data:{message:"Cannot save"}}});
  expect(store.resumeError()).toBe("Cannot save");
  roster({suspension:{...suspension,requestId:"changed"}});
  expect(store.resumeError()).toBe("");
  roster();
  expect(store.composerBlock()).toBeNull();
  expect(store.composerDraft()).toBe("save this");
});

test("an occupied chat forks once, without takeover or a second copy of the follow-up", () => {
  const {store,calls,relay,local,summary,roster,branches} = connectedStore();
  roster({state:"occupied"});
  store.draftMode.set(false);
  const b = store.branch;
  b.open();
  b.followUp.set("Continue");
  b.submit();
  b.submit();
  expect(calls).toEqual(["relay:branch"]);
  expect(branches[0]).toEqual({machineId:"a",sourceSessionId:"chat",vendor:"codex",followUp:"Continue"});
  const created = {type:"session.lifecycle",change:"created",requestId:"branch-1",sourceMachineId:"a",
    sessionId:"new",summary:{...summary,sessionId:"new"}};
  local.emit(created);
  relay.emit({...created,sourceMachineId:"other"});
  expect(store.selectedSessionId()).toBe("chat");
  relay.emit(created);
  expect(store.selectedSessionId()).toBe("new");
  expect(calls).toEqual(["relay:branch","relay:attach"]);
  expect(b.intent()).toBeNull();
});

test("branch folds the 1M choice into one row and preserves its exact ID on the target machine",()=>{
  const {store,relay,branches}=connectedStore();
  store.draftMode.set(false);
  store.remoteMachines.update(rows=>[...rows,{machineId:"b",name:"Beta",online:true,capabilities:["codex"]}]);
  store.shared.permissions.set({a:"write",b:"write"});
  for(const id of ["a","b"]) relay.emit({type:"machine.models.result",machineId:id,sourceMachineId:id,
    models:[{vendor:"codex",id:"base",label:"Base"},{vendor:"codex",id:"base[1m]",label:"Base (1M context)"}]});
  const b=store.branch;
  b.open();
  b.model.set("base[1m]");
  b.pickMachine("b");
  expect(b.models().map(m=>m.id)).toEqual(["base"]);
  b.cwd.set("/other");
  b.submit();
  expect(branches[0]?.model).toBe("base[1m]");
});

test("cross-machine branch pins prompt, model and target; only a matching export may carry history", () => {
  const {store,calls,relay,branches} = connectedStore();
  store.draftMode.set(false);
  store.remoteMachines.update(rows => [...rows,{machineId:"b",name:"Beta",online:true,capabilities:["codex"]}]);
  store.shared.permissions.set({a:"write",b:"write"});
  for (const id of ["a","b"]) relay.emit({type:"machine.models.result",sourceMachineId:id,machineId:id,
    models:[{vendor:"codex",id,label:id}]});
  expect(store.activeVendorModels().map(m=>m.id)).toEqual(["a"]);
  const b = store.branch;
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",seq:42,event:{kind:"user_message",data:{text:"First"}}});
  store.selectSession("chat");
  b.open(store.activeTranscript().entries[0]);
  expect(b.followUp()).toBe("First");
  b.pickMachine("b");
  expect(b.cwd()).toBe("");
  expect(b.models().map(m=>m.id)).toEqual(["b"]);
  b.submit();
  expect(branches.length).toBe(0);
  b.cwd.set("/other");
  b.model.set("b");
  b.submit();
  const at = {space:"live",seq:42,side:"user"};
  expect(branches[0]).toEqual({machineId:"a",sourceSessionId:"chat",at,vendor:"codex",model:"b"});
  const seed = {text:"history",sourceVendor:"codex",turns:3,omittedTurns:0,truncated:false};
  const result = {type:"session.branchExport.result",requestId:"branch-1",sourceMachineId:"a",machineId:"a",sessionId:"chat",seed};
  relay.emit({...result,sourceMachineId:"b"});
  relay.emit({...result,sessionId:"other"});
  expect(branches.length).toBe(1);
  relay.emit(result);
  relay.emit(result);
  expect(branches[1]).toEqual({machineId:"b",sourceMachineId:"a",sourceSessionId:"chat",vendor:"codex",
    model:"b",at,seed,followUp:"First",cwd:"/other"});
  expect(calls).toEqual(["relay:attach","relay:export","relay:branch"]);
  relay.emit({type:"session.event",requestId:"branch-2",sessionId:"spawn",sourceMachineId:"b",
    event:{kind:"error",data:{message:"Denied"}}});
  expect(b.busy()).toBe(false);
  expect(b.error()).toContain("Denied");
  expect(b.followUp()).toBe("First");
});

test("losing the relay cannot send chat actions or terminal input to loopback", () => {
  const {store, calls, relay,roster} = connectedStore();
  store.draftMode.set(false);
  relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",seq:1,
    event:{kind:"permission_request",data:{requestId:"first",tool:"Read"}}});
  roster({status:"running"});
  const permission = store.permissionTarget();
  expect(!!permission).toBe(true);
  store.composerDraft.set("private");
  relay.emit({type:"nsh.relay.state",state:"disconnected"});
  store.sendMessage();
  store.setSessionModel("model");
  store.setSessionPermissionMode("auto");
  store.interruptActiveSession();
  store.decidePermission(permission,"allow");
  store.sendTerminalInput("relay","tty","secret");
  expect(calls.join()).toBe("");
  expect(store.composerDraft()).toBe("private");
});

test("observer, occupied, subagent and machine read-only sessions reject writes; dead sessions can resume", () => {
  const {store, calls, relay, local, roster, summary} = connectedStore();
  for (const changes of [{state:"occupied"},{parentSessionId:"parent"},{state:"unknown"}]) {
    roster(changes);
    store.sendMessage("blocked");
  }
  roster({state:"dead"});
  store.shared.permissions.set({a:"read"});
  store.sendMessage("blocked");
  store.shared.permissions.set({a:"write"});
  const presence = (role: string) => relay.emit({type:"presence", sourceMachineId:"a", sessionId:"chat",viewers:[{userId:"me",role}]});
  presence("observer");
  store.sendMessage("blocked");
  presence("collaborator");
  store.sendMessage("resume");
  local.emit({type:"session.list.result", sessions:[{...summary,sessionId:"desk",machineId:"desk"}]});
  store.selectedSessionId.set("desk");
  store.sendMessage("local");
  expect(calls.join()).toBe("relay:resume,local:local");
});

test("draft header discards the selected draft and leaves the spawn refusal visible until dismissed",async()=>{
  const app=await open("./DraftHeader.fixture.tsx",{platform:"windows",width:1120,height:820});
  expect(app.texts()).toContain("New chat · Local");
  await app.press("id:spawn-submit-btn");
  await app.waitFor("id:spawn-failure-dismiss");
  expect(app.value("id:draft-prompt-input")).toBe("Update the notes");
  await app.press("id:draft-close");
  expect(app.texts()).toContain("No session was started: Claude is unavailable in this project.");
  await app.press("id:new-chat-btn");
  expect(app.value("id:draft-prompt-input")).toBe("");
  await app.press("id:spawn-failure-dismiss");
  expect(app.layout("id:spawn-failure-dismiss")).toBeNull();
});

test("draft header rejects another machine's refusal and clears on retry without affecting a different draft",async()=>{
  const {store,relay}=connectedStore();
  store.openNewChatDraft("/local","local");
  store.draftText.set("Private notes");
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  store.draftText.set("Summarize");
  await store.spawnNewSession();
  const refuse=(sourceMachineId:string)=>relay.emit({type:"session.event",requestId:"start",sessionId:"failed",
    sourceMachineId,event:{kind:"error",data:{message:"Unavailable"}}});
  refuse("b");
  expect(store.spawnFailure()).toBeNull();
  refuse("a");
  expect(store.spawnFailure()?.reason).toBe("Unavailable");
  await store.spawnNewSession();
  expect(store.spawnFailure()).toBeNull();
  refuse("a");
  store.cancelDraft();
  expect(store.draftText()).toBe("");
  store.openNewChatDraft("/local","local");
  expect(store.draftText()).toBe("Private notes");
});

test("draft header discard during a pending start never sends the prompt on a late acknowledgement",async()=>{
  const {store,relay,summary,calls}=connectedStore();
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  store.draftText.set("Discard this");
  await store.spawnNewSession();
  store.cancelDraft();
  relay.emit({type:"session.lifecycle",change:"created",sourceMachineId:"a",requestId:"start",
    sessionId:"new",summary:{...summary,sessionId:"new"}});
  expect(store.draftText()).toBe("");
  expect(calls).toEqual(["relay:spawn"]);
});

test("reopening a project draft on the same machine preserves the chosen folder, text and files",()=>{
  const {store,relay}=connectedStore();
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[
    {projectId:"alpha",machineId:"a",name:"Alpha",path:"/repo"},
    {projectId:"beta",machineId:"a",name:"Beta",path:"/extra"},
  ]});
  store.openNewChatDraft("/repo","a");
  store.draftText.set("Private to Alpha");
  store.draftFiles.set([{id:"f",payload:"AA==",name:"file",bytes:1}]);
  const beta=store.draftGroups().find(p=>p.root.projectId==="beta")!;
  store.openNewChatDraft(undefined,"local");
  store.openNewChatDraft("/extra","a",beta);
  expect(store.spawnCwd()).toBe("/repo");
  expect(store.draftText()).toBe("Private to Alpha");
  expect(store.draftFiles().length).toBe(1);
  store.chooseDraftLocation(null);
  store.openNewChatDraft("/extra","a",beta);
  expect(store.draftProject()).toBeNull();
  store.cancelDraft();
  store.openNewChatDraft("/extra","a",beta);
  expect(store.spawnCwd()).toBe("/extra");
  expect(store.draftText()).toBe("");
});

test("reopening a project draft with only an attachment does not move it away from the default folder",async()=>{
  const {store,relay}=connectedStore();
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[
    {projectId:"alpha",machineId:"a",name:"Alpha",path:"/repo"},
    {projectId:"beta",machineId:"a",name:"Beta",path:"/extra"},
  ]});
  store.openNewChatDraft(undefined,"a");
  expect(store.spawnCwd()).toBe("/repo");
  const reading=store.readDraftAttachments(async()=>({files:[{id:"f",payload:"AA==",name:"file",bytes:1}],error:null}));
  store.openNewChatDraft("/extra","a");
  expect(store.spawnCwd()).toBe("/repo");
  await reading;
  store.openNewChatDraft("/extra","a");
  expect(store.spawnCwd()).toBe("/repo");
  expect(store.draftFiles().length).toBe(1);
});

test("reopening a project draft while starting keeps the first prompt tied to a single request",async()=>{
  const {store,calls,relay,summary}=connectedStore();
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[
    {projectId:"alpha",machineId:"a",name:"Alpha",path:"/repo"},
    {projectId:"beta",machineId:"a",name:"Beta",path:"/extra"},
  ]});
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  store.draftText.set("first");
  await store.spawnNewSession();
  store.openNewChatDraft("/extra","a");
  expect(store.spawnCwd()).toBe("/repo");
  await store.spawnNewSession();
  expect(calls.join()).toBe("relay:spawn");
  relay.emit({type:"session.lifecycle",change:"created",requestId:"start",sessionId:"new",sourceMachineId:"a",
    summary:{...summary,sessionId:"new"}});
  expect(calls.join()).toBe("relay:spawn,relay:attach,relay:first");
});

test("first prompt cannot dispatch or upload to an implicit provider",async()=>{
  const {store,calls,relay}=connectedStore();
  store.openNewChatDraft("/repo","a");
  Object.assign(relay,{uploadAttachment:async()=>{calls.push("uploaded");return "/file";}});
  store.draftFiles.set([{id:"x",name:"image.png",bytes:3,payload:"AP+A"}]);
  store.draftText.set("review");
  await store.spawnNewSession("/model default");
  expect(store.draftError()).toBe("Choose a provider.");
  await store.spawnNewSession();
  expect(calls).toEqual([]);
  expect(store.draftError()).toBe("Choose a provider.");
  expect(store.draftText()).toBe("review");
  expect(store.draftFiles().length).toBe(1);
});

test("first prompt waits for the selected machine, attaches on relay before roster, and only spawns once", async () => {
  const {store, calls, relay, summary} = connectedStore();
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  store.draftText.set("first");
  await store.spawnNewSession();
  await store.spawnNewSession();
  const created = {type:"session.lifecycle", change:"created", requestId:"start", sessionId:"new",summary:{...summary,sessionId:"new"}};
  relay.emit({...created,sourceMachineId:"other"});
  expect(calls.join()).toBe("relay:spawn");
  relay.emit({...created,sourceMachineId:"a"});
  expect(calls.join()).toBe("relay:spawn,relay:attach,relay:first");
  expect(store.activeSession()?.sessionId).toBe("new");
  expect(store.draftText()).toBe("");
});

test("failed first prompt keeps the text and staged attachments, and disconnect cancels a pending spawn", async () => {
  const {store, relay, calls, summary} = connectedStore();
  store.openNewChatDraft("/repo", "a");
  store.spawnVendor.set("claude");
  store.draftFiles.set([{id:"f",payload:"AA==",name:"file",bytes:1}]);
  store.draftText.set("first");
  await store.spawnNewSession();
  relay.emit({type:"session.event",requestId:"start",sourceMachineId:"other",event:{kind:"error"}});
  expect(store.spawning()).toBe(true);
  relay.emit({type:"nsh.relay.state",state:"disconnected"});
  relay.emit({type:"session.lifecycle",change:"created",sourceMachineId:"a",requestId:"start",sessionId:"new",summary:{...summary,sessionId:"new"}});
  expect(store.spawning()).toBe(false);
  expect(store.draftMode()).toBe(true);
  expect(store.draftFiles()[0].name).toBe("file");
  expect(store.draftText()).toBe("first");
  expect(calls.join()).toBe("relay:a:/repo:file:AA==,relay:spawn");
});

test("switching sessions and machines keeps unsent text and staged files with their original target", () => {
  const {store, local, summary} = connectedStore();
  local.emit({type:"session.list.result",sessions:[{...summary,sessionId:"desk",machineId:"desk"}]});
  store.composerDraft.set("private");
  store.selectedSessionId.set("desk");
  expect(store.composerDraft()).toBe("");
  store.selectedSessionId.set("chat");
  expect(store.composerDraft()).toBe("private");
  store.openNewChatDraft("/repo","a");
  store.draftText.set("new remote");
  store.draftFiles.set([{id:"f",payload:"AA==",name:"file",bytes:1}]);
  store.openNewChatDraft("/local","local");
  expect(store.draftText()).toBe("");
  expect(store.draftFiles().length).toBe(0);
  store.openNewChatDraft("/repo","a");
  expect(store.draftText()).toBe("new remote");
  expect(store.draftFiles()[0].name).toBe("file");
});

test("explicit local draft wins over a remote filter and switching workspaces cannot clear a different draft", async () => {
  const {store, calls, relay, summary} = connectedStore();
  store.machineFilter.set("a");
  store.openNewChatDraft("/local", "local");
  expect(store.draftBlock()).toBeNull();
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  store.draftText.set("remote");
  await store.spawnNewSession();
  store.shared.selected.set("another");
  store.draftText.set("another project");
  relay.emit({type:"session.lifecycle",change:"created",sourceMachineId:"a",requestId:"start",sessionId:"new",summary:{...summary,sessionId:"new"}});
  expect(store.draftText()).toBe("another project");
  expect(calls.join()).toBe("relay:spawn");
  store.shared.selected.set("");
  store.openNewChatDraft("/repo","a");
  expect(store.draftText()).toBe("remote");
  expect(store.draftError()).toBeNull();
});

test("refusals are tied to a machine, session and message; retry leaves newer text intact", () => {
  const {store, relay, calls} = connectedStore();
  store.sendMessage("please review");
  const refusal = {type:"session.event",sessionId:"chat",requestId:"input-1",sourceMachineId:"a",
    event:{kind:"error",data:{message:"Busy"}}};
  relay.emit({...refusal,sourceMachineId:"b"});
  relay.emit({...refusal,sessionId:"other"});
  expect(store.sendFailure()).toBeNull();
  relay.emit(refusal);
  expect(store.sendFailure()?.text).toBe("please review");
  expect(store.sendFailure()?.reason).toBe("Busy");
  store.composerDraft.set("next");
  store.shared.permissions.set({a:"read"});
  store.resendFailed();
  expect(calls.join()).toBe("relay:please review");
  store.shared.permissions.set({a:"write"});
  store.resendFailed();
  store.resendFailed();
  expect(calls.join()).toBe("relay:please review,relay:please review");
  expect(store.composerDraft()).toBe("next");
  relay.emit({...refusal,requestId:"input-2"});
  store.dismissFailure();
  expect(store.sendFailure()).toBeNull();
});

test("a rejected first prompt stays available on the created chat", async () => {
  const {store, relay, summary} = connectedStore();
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  await store.spawnNewSession("review @file");
  relay.emit({type:"session.lifecycle",change:"created",sourceMachineId:"a",requestId:"start",sessionId:"new",summary:{...summary,sessionId:"new"}});
  relay.emit({type:"session.event",sessionId:"new",sourceMachineId:"a",requestId:"input-3",event:{kind:"error",data:{message:"Busy"}}});
  expect(store.sendFailure()?.text).toBe("review @file");
});

test("refusal notice resends only by hand and dismisses without retrying", async () => {
  const app = await open("./Refusal.fixture.tsx", {platform:"windows",width:430,height:600});
  expect(app.texts()).toContain("Your message was not sent: Keyboard in use");
  expect(app.texts()).toContain("Unsent prompt");
  expect(app.texts()).toContain("Attempts: 1");
  await app.press("id:resend-message");
  expect(app.texts()).toContain("Attempts: 2");
  expect(app.layout("id:send-failure")).toBeNull();
  await app.press("id:refuse");
  await app.press("id:block");
  expect(app.layout("id:resend-message")).toBeNull();
  expect(app.texts()).toContain("Unsent prompt");
  await app.press("id:dismiss-failure");
  expect(app.texts()).toContain("Attempts: 2");
  expect(app.layout("id:send-failure")).toBeNull();
});

test("confirmation retires only the named send and unknown sessions give actionable recovery", () => {
  const {store, relay} = connectedStore();
  store.sendMessage("accepted");
  store.sendMessage("lost");
  relay.emit({type:"session.inputAccepted",sessionId:"chat",clientMsgId:"input-1",sourceMachineId:"a"});
  for (const requestId of ["input-1","input-2"]) {
    relay.emit({type:"session.event",sessionId:"chat",sourceMachineId:"a",requestId,
      event:{kind:"error",data:{message:"unknown session chat"}}});
  }
  expect(store.sendFailure()?.text).toBe("lost");
  expect(store.sendFailure()?.reason).toContain("Start a new conversation");
});

test("draft chooses a project before its folders, clears them independently, and preserves capitalization", async () => {
  const app = await open("./Controls.fixture.tsx", {platform:"windows",width:600,height:650});
  expect(app.texts()).toContain("My app");
  await app.press("id:draft-project-btn");
  await app.press("id:draft-project-1");
  expect(app.texts()).toContain("Choose folder");
  await app.press("id:draft-folder-btn");
  expect(app.texts()).toContain("C:/assets");
  expect(app.texts().includes("C:/work/kax")).toBe(false);
  await app.press("id:draft-folder-1");
  expect(app.texts()).toContain("C:/assets");
  await app.press("id:draft-clear-folder");
  expect(app.texts()).toContain("Design");
  await app.press("id:draft-clear-project");
  expect(app.texts()).toContain("Choose project");
  expect(app.layout("id:draft-folder-btn")).toBeNull();
});

test("recent folders require a registered exact match on this machine and disambiguate checkouts", () => {
  const {store, local, summary} = connectedStore();
  const paths = ["/one/app","/two/app","/unused","/selected"];
  store.localProjects.set(paths.map((path,i) => ({machineId:"local",path,name:"Project " + i,projectId:String(i)})));
  local.emit({type:"session.list.result",sessions:["/one/app/sub","/two/app","/one/app","/selected","/one/app"].map((cwd,i) =>
    ({...summary,machineId:"local",cwd,sessionId:"s"+i,modifiedAt:new Date(1000*i).toISOString()}))});
  store.openNewChatDraft("/selected","local");
  expect(store.recentFolders().map(c => c.label)).toEqual(["one/app","two/app"]);
  store.connectionState.set("disconnected");
  expect(store.recentFolders()).toEqual([]);
});

test("durable draft recovery clips only the saved copy, keeps a failed prompt and clears after creation",async()=>{
  let saved="";
  const storage={getItem:async()=>saved,setItem:async(_key:string,value:string)=>{saved=value;}};
  const {store,relay}=connectedStore(storage);
  await store.recovery.ready;
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("codex");
  store.draftPermissionMode.set("plan");
  store.draftText.set("x".repeat(131072)+"tail");
  expect(store.recovery.overflow()).toBe(true);
  await store.spawnNewSession();
  relay.emit({type:"session.event",requestId:"start",sourceMachineId:"a",sessionId:"failed",
    event:{kind:"error",data:{message:"Refused"}}});
  await store.recovery.flush();
  expect(store.draftText().endsWith("tail")).toBe(true);
  const restored=connectedStore(storage);
  await restored.store.recovery.ready;
  restored.store.openNewChatDraft(undefined,"a");
  expect(restored.store.draftText().length).toBe(131072);
  expect(restored.store.draftPermissionMode()).toBe("plan");
  expect(restored.store.spawnVendor()).toBe("codex");
  await restored.store.spawnNewSession();
  restored.relay.emit({type:"session.lifecycle",change:"created",sourceMachineId:"a",requestId:"start",sessionId:"new",
    summary:{...restored.summary,sessionId:"new"}});
  await restored.store.recovery.flush();
  expect(saved).toBe("{}");
});

test("durable draft recovery requires a chosen folder or explicit clear and never saves file payloads",async()=>{
  let saved="";
  const storage={getItem:async()=>saved,setItem:async(_key:string,value:string)=>{saved=value;}};
  const {store}=connectedStore(storage);
  await store.recovery.ready;
  store.openNewChatDraft(undefined,"a");
  store.draftText.set("private");
  await store.recovery.flush();
  expect(saved).toBe("");
  store.draftFiles.set([{id:"x",name:"image.png",bytes:3,payload:"AP+A"}]);
  store.chooseDraftLocation(null);
  await store.recovery.flush();
  expect(saved.includes("AP+A")).toBe(false);
  const next=connectedStore(storage).store;
  await next.recovery.ready;
  next.openNewChatDraft(undefined,"a");
  expect(next.draftText()).toBe("private");
  expect(next.spawnCwd()).toBe("");
  next.cancelDraft();
  await next.recovery.flush();
  expect(saved).toBe("{}");
});

test("durable draft recovery never replaces unread drafts after a failed load",async()=>{
  const writes:string[]=[];
  const {store}=connectedStore({getItem:async()=>{throw Error("offline");},
    setItem:async(_key:string,value:string)=>{writes.push(value);}});
  await store.recovery.ready;
  store.openNewChatDraft("/repo","a");
  store.draftText.set("still editable");
  await store.recovery.flush();
  expect(store.recovery.error()).toBe(true);
  expect(store.draftText()).toBe("still editable");
  expect(writes).toEqual([]);
});

test("durable draft edits merge with late storage and unavailable providers require reselection",async()=>{
  const id=JSON.stringify(["local","local",""]);
  const storage={getItem:async()=>JSON.stringify({[id]:{path:"/repo",vendor:"future",effort:"high",text:"old"}}),
    setItem:async()=>{}};
  const {store}=connectedStore(storage);
  store.openNewChatDraft(undefined,"local");
  store.draftText.set("new");
  await store.recovery.ready;
  store.daemonInfo.set({machineId:"workstation"});
  expect(store.draftText()).toBe("new");
  expect(store.draftBlock()?.includes("provider")).toBe(true);
  store.spawnVendor.set("claude");
  expect(store.draftBlock()).toBeNull();
  expect(store.effortOptions(null,true)?.choice).toBeUndefined();
});

test("durable draft sign-out while loading removes only the signed-out scope",async()=>{
  const id=JSON.stringify(["local","local",""]);
  const other=JSON.stringify(["signed-out","host",""]);
  let saved=JSON.stringify({[id]:{path:"/repo",text:"keep"},[other]:{path:"/repo",text:"private"}});
  const {store}=connectedStore({getItem:async()=>saved,setItem:async(_key:string,value:string)=>{saved=value;}});
  store.recovery.forget(key=>key===other);
  await store.recovery.flush();
  expect(saved.includes("private")).toBe(false);
  expect(saved.includes("keep")).toBe(true);
});

test("draft effort stays with its machine until session creation and follows a provider switch",async()=>{
  let saved="";
  const storage={getItem:async()=>saved,setItem:async(_key:string,value:string)=>{saved=value;}};
  const {store}=connectedStore(storage);
  await store.recovery.ready;
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("codex");
  const models=[{vendor:"codex",id:"default",label:"Default",efforts:["low","high"]}];
  store.catalogs.set(new Map([["relay:a",models]]));
  store.chooseEffort("high",true);
  expect(store.effortOptions(null,true)?.choice).toBe("high");
  expect(store.settings().effortByVendor.codex).toBeUndefined();
  await store.recovery.flush();
  store.openNewChatDraft(undefined,"local");
  store.spawnVendor.set("codex");
  expect(store.effortOptions(null,true)?.choice).toBeUndefined();
  const {store:next,relay,summary,efforts}=connectedStore(storage);
  await next.recovery.ready;
  next.catalogs.set(new Map([["relay:a",models]]));
  next.openNewChatDraft("/repo","a");
  expect(next.effortOptions(null,true)?.choice).toBe("high");
  next.spawnVendor.set("claude");
  next.spawnVendor.set("codex");
  expect(next.effortOptions(null,true)?.choice).toBeUndefined();
  next.chooseEffort("low",true);
  await next.spawnNewSession("hello");
  expect(next.settings().effortByVendor.codex).toBeUndefined();
  relay.emit({type:"session.lifecycle",change:"created",sourceMachineId:"a",requestId:"start",sessionId:"new",
    summary:{...summary,sessionId:"new",model:"default"}});
  expect(efforts.at(-1)).toBe("low");
  expect(next.settings().effortByVendor.codex).toBe("low");
});

test("durable drafts isolate provider and permission choices on another machine",()=>{
  const {store}=connectedStore();
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("codex");
  store.draftModel.set("example");
  store.draftPermissionMode.set("bypass");
  store.openNewChatDraft(undefined,"local");
  expect(store.draftPermissionMode()).toBe("ask");
  expect(store.spawnVendor()).toBe("claude");
  expect(store.draftModel()).toBe("default");
  store.openNewChatDraft(undefined,"a");
  expect(store.draftModel()).toBe("example");
});

test("draft location remembers only successful starts across reload and ignores a refiled path",async()=>{
  const {store,relay,summary}=connectedStore();
  const projects=[
    {name:"A",machineId:"a",projectId:"alpha",path:"/repo"},
    {name:"Extra",machineId:"a",projectId:"extra",parentProjectId:"alpha",path:"/extra"},
  ];
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects});
  store.openNewChatDraft("/extra","a");
  store.spawnVendor.set("claude");
  await store.spawnNewSession("hello");
  expect(store.settings().lastChatLocations).toEqual({});
  relay.emit({type:"session.lifecycle",change:"created",sourceMachineId:"a",requestId:"start",sessionId:"new",
    summary:{...summary,sessionId:"new",cwd:"/extra"}});
  const restored=connectedStore();
  restored.store.openNewChatDraft(undefined,"a");
  expect(restored.store.spawnCwd()).toBe("/repo");
  restored.store.settings.set(normalizeSettings(JSON.parse(JSON.stringify(store.settings()))));
  expect(restored.store.spawnCwd()).toBe("/repo");
  restored.relay.emit({type:"project.list.result",sourceMachineId:"a",projects});
  expect(restored.store.spawnCwd()).toBe("/extra");
  restored.store.openNewChatDraft("/repo","a");
  expect(restored.store.spawnCwd()).toBe("/repo");
  restored.store.cancelDraft();
  restored.store.openNewChatDraft(undefined,"a");
  expect(restored.store.spawnCwd()).toBe("/extra");
  restored.store.cancelDraft();
  restored.relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[
    projects[0],{...projects[1],parentProjectId:undefined},
  ]});
  restored.store.openNewChatDraft(undefined,"a");
  expect(restored.store.spawnCwd()).toBe("/repo");
});

test("draft location resolves an explicit path only when its own machine reports the folder",()=>{
  const {store,relay}=connectedStore();
  store.openNewChatDraft("/late","a");
  const report=(machineId:string)=>relay.emit({type:"project.list.result",sourceMachineId:machineId,
    projects:[{name:"Late",machineId,projectId:"late-"+machineId,path:"/late"}]});
  report("b");
  expect(store.spawnCwd()).toBe("");
  report("a");
  expect(store.draftFolder()?.projectId).toBe("late-a");
});

test("draft location keeps an explicit selection or clear with its unsent prompt across machines",()=>{
  const {store,relay}=connectedStore();
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[
    {name:"A",machineId:"a",projectId:"alpha",path:"/repo"},
    {name:"Extra",machineId:"a",projectId:"extra",path:"/extra"},
  ]});
  store.openNewChatDraft("/extra","a");
  store.draftText.set("keep");
  store.openNewChatDraft(undefined,"local");
  store.openNewChatDraft(undefined,"a");
  expect(store.spawnCwd()).toBe("/extra");
  store.chooseDraftLocation(null);
  store.openNewChatDraft(undefined,"local");
  store.openNewChatDraft(undefined,"a");
  expect(store.draftText()).toBe("keep");
  expect(store.draftProject()).toBeNull();
});

function sharedDraft(registered = true) {
  const state=connectedStore();
  const {store,relay}=state;
  store.remoteMachines.update(ms=>[...ms,{...ms[0],machineId:"b"}]);
  store.shared.permissions.set({a:"write",b:"write"});
  const createdAt="2026-01-01";
  const roster=(second:string)=>store.shared.workspaces.set([{
    workspaceId:"w",name:"Studio",role:"owner",projects:[{
      projectId:"org",workspaceId:"w",name:"My app",createdAt,
      checkouts:["a","b"].map(machineId=>({projectId:"org",machineId,path:"/repo",createdAt,
        checkoutId:machineId==="a"?"first":second,daemonProjectId:machineId==="a"?"alpha":null})),
    }],
  }]);
  roster("second");
  store.shared.selected.set("w");
  if (registered) relay.emit({type:"project.list.result",sourceMachineId:"b",projects:[
    {projectId:"beta",machineId:"b",name:"Beta",path:"/repo"},
  ]});
  const starts:Record<string,unknown>[]=[];
  Object.assign(relay,{spawnSession(raw:string) {starts.push(JSON.parse(raw));return "start";}});
  store.openNewChatDraft("/repo","b");
  store.spawnVendor.set("claude");
  store.draftText.set("hello");
  return {...state,starts,replace:()=>roster("replacement")};
}

test("sidebar folder grouping resolves nested and linked checkouts within the registered project",()=>{
  const {store,local,summary}=connectedStore();
  store.machineFilter.set("local");
  store.settings.update(s=>({...s,machineSessionViews:{local:{groupBy:"folder",sort:"created",pageSize:10,window:"all"}}}));
  const requests:string[]=[];
  Object.assign(local,{listWorktrees(id:string){requests.push(id);}});
  const vcs={kind:"git",refKind:"branch",capabilities:{isolation:"worktree",merge:true}};
  const projects=[
    {projectId:"root",machineId:"local",name:"App",path:"/repo"},
    {projectId:"docs",parentProjectId:"root",machineId:"local",name:"Docs",path:"/repo/docs",vcs},
    {projectId:"other",machineId:"local",name:"Other",path:"/repo/docs/private"},
  ];
  local.emit({type:"project.list.result",projects});
  expect(requests).toEqual(["docs"]);
  const inventory=()=>local.emit({type:"worktree.list.result",projectId:"docs",worktrees:[{projectId:"docs",path:"/side",ref:"feature",worktreeId:"branch",isPrimary:false,status:{state:"clean",changedFiles:0}}]});
  inventory();
  local.emit({type:"session.list.result",sessions:[
    {sessionId:"nested",cwd:"/repo/docs/private/src"},
    {sessionId:"sibling",cwd:"/repo/docs-other"},
    {sessionId:"linked",cwd:"/other-drive",repoRoot:"/repo/docs"},
    {sessionId:"listed",cwd:"/side/src"},
  ].map(row=>({...summary,machineId:"local",projectId:"root",...row}))});
  const chats=(label:string)=>sessionList(store,{}).groups.find(g=>g.label===label)?.sessions.map(s=>s.sessionId).sort();
  expect(chats("docs")).toEqual(["linked","listed","nested"]);
  expect(chats("repo")).toEqual(["sibling"]);
  expect(chats("private")).toEqual([]);
  local.emit({type:"project.list.result",projects:[...projects,projects[1]]});
  local.emit({type:"project.list.result",projects:[projects[0],{...projects[1],path:"/replacement"}]});
  expect(store.worktrees.rows().docs).toBe(undefined);
  local.emit({type:"project.list.result",projects:[projects[0]]});
  inventory();
  expect(store.worktrees.rows().docs).toBe(undefined);
});

test("sidebar folder grouping follows a linked checkout before its chat opens and forgets removed registrations",()=>{
  const {store,relay,summary,calls}=sharedDraft();
  Object.assign(relay,{listWorktrees(machine:string,id:string){calls.push(machine+":"+id);}});
  store.machineFilter.set("a");
  store.shared.workspaces.update(ws=>ws.map(w=>({...w,projects:w.projects.map(p=>({...p,checkouts:[
    ...p.checkouts,{...p.checkouts[0],checkoutId:"docs",daemonProjectId:"docs",path:"/docs"},
  ]}))})));
  const view={groupBy:"folder",sort:"created",pageSize:10,window:"all"} as const;
  store.settings.update(s=>({...s,machineSessionViews:{a:view,b:view}}));
  const vcs={kind:"git",refKind:"branch",capabilities:{isolation:"worktree",merge:true}};
  const project=(machineId:string)=>({projectId:"docs",name:"Docs",machineId,path:"/docs",vcs});
  for(const id of ["a","b"]) relay.emit({type:"project.list.result",sourceMachineId:id,projects:[
    {machineId:id,name:"Repo",projectId:"alpha",path:"/repo"},project(id),
  ]});
  relay.emit({type:"project.lifecycle",sourceMachineId:"a",change:"health",project:project("a")});
  expect(calls).toEqual(["a:docs","b:docs"]);
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[{...summary,projectId:"alpha",cwd:"/linked/src"}]});
  const row={projectId:"docs",worktreeId:"w",path:"/linked",ref:"feat",isPrimary:false,status:{state:"clean",changedFiles:0}};
  const inventory=(sourceMachineId:string)=>relay.emit({sourceMachineId,type:"worktree.list.result",projectId:"docs",worktrees:[row]});
  const grouped=()=>sessionList(store,{}).groups.find(g=>g.label==="docs")?.sessions.map(s=>s.sessionId);
  inventory("b");
  expect(grouped()).toEqual([]);
  inventory("a");
  expect(grouped()).toEqual(["chat"]);
  relay.emit({type:"worktree.lifecycle",sourceMachineId:"a",change:"removed",worktree:row});
  expect(grouped()).toEqual([]);
  relay.emit({type:"worktree.lifecycle",sourceMachineId:"a",change:"created",worktree:row});
  expect(grouped()).toEqual(["chat"]);
  relay.emit({type:"project.lifecycle",sourceMachineId:"a",change:"removed",project:project("a")});
  inventory("a");
  expect(grouped()).toEqual([]);
});

test("sidebar folder grouping never assigns a same-path remote row to the current host",()=>{
  const {store,summary}=sharedDraft();
  store.machineFilter.set("a");
  store.shared.workspaces.update(ws=>ws.map(w=>({...w,projects:w.projects.map(p=>({...p,checkouts:[
    ...p.checkouts,{...p.checkouts[0],checkoutId:"docs",daemonProjectId:"docs",path:"/repo/docs"},
  ]}))})));
  const view={groupBy:"folder",sort:"created",pageSize:10,window:"all"} as const;
  store.settings.update(s=>({...s,machineSessionViews:{a:view,b:view}}));
  const rows=["a","b"].map(machineId=>({...summary,machineId,sessionId:machineId,cwd:"/repo/docs/src"}));
  const list=sessionList({...store,filteredSessions:()=>rows} as typeof store,{});
  expect(list.groups.flatMap(g=>g.sessions.map(s=>s.sessionId))).toEqual(["a"]);
});

test("workspace sidebar orders headings by pins then activity even when older rows are hidden",()=>{
  const {store,relay,summary}=sharedDraft();
  store.selectedSessionId.set(null);
  store.shared.workspaces.update(ws=>ws.map(w=>({...w,projects:[
    {...w.projects[0],projectId:"idle",name:"Idle",checkouts:[]},...w.projects,
  ]})));
  store.settings.set({...store.settings(),machineSessionViews:{a:{sort:"created",window:"7d",groupBy:"project",pageSize:10}}});
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[]});
  expect(sessionList(store,{}).groups.map(g=>g.label)).toEqual(["Idle","My app"]);
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[{...summary,modifiedAt:"2020-01-01"}]});
  const groups=()=>sessionList(store,{}).groups;
  expect(groups().map(g=>g.label)).toEqual(["My app","Idle"]);
  expect(groups()[0].sessions.length).toBe(0);
  const idle=groups()[1].entry.key;
  store.settings.set({...store.settings(),pinnedProjects:[idle],machineSessionViews:{
    a:{sort:"created",window:"7d",groupBy:"folder",pageSize:10},
  }});
  expect(groups().map(g=>g.label)).toEqual(["Idle","repo"]);
  store.settings.set({...store.settings(),pinnedSessions:["first","second"].map(id=>JSON.stringify(["a",id]))});
  relay.emit({type:"session.list.result",sourceMachineId:"a",sessions:[
    {...summary,sessionId:"first",startedAt:"2019-01-01",modifiedAt:"2021-01-01"},
    {...summary,sessionId:"second",startedAt:"2020-01-01",modifiedAt:"2020-01-01"},
  ]});
  expect(sessionList(store,{}).pinned.map(s=>s.sessionId)).toEqual(["first","second"]);
  expect(groups()[1].sessions.map(s=>s.sessionId)).toEqual(["second","first"]);
});

test("workspace sidebar scopes same-path folders, counts and bulk review to the selected machine",()=>{
  const {store,relay,summary}=sharedDraft();
  store.selectedSessionId.set(null);
  const ended={...summary,state:"dead",modifiedAt:"2020-01-01"};
  for (const id of ["a","b"]) relay.emit({type:"session.list.result",sourceMachineId:id,
    sessions:[{...ended,machineId:id,sessionId:"chat-"+id}]});
  const group=()=>sessionList(store,{}).groups[0];
  expect(group().entry.folders.length).toBe(2);
  expect(group().folders.map(f=>f.machineId)).toEqual(["a"]);
  expect(group().sessionCount).toBe(1);
  store.filing.open();
  store.filing.days.set(7);
  expect(store.filing.preview().map(s=>s.machineId)).toEqual(["a"]);
  store.selectSidebarMachine("b");
  expect(group().folders.map(f=>f.machineId)).toEqual(["b"]);
  expect(group().sessionCount).toBe(1);
  store.remoteMachines.update(ms=>ms.filter(m=>m.machineId!=="b"));
  expect(group().folders.map(f=>f.machineId)).toEqual(["a"]);
  expect(group().sessionCount).toBe(1);
  store.remoteMachines.set([]);
  expect(group().entry.folders.length).toBe(2);
  expect(group().folders.length).toBe(0);
  expect(group().sessionCount).toBe(0);
});

test("checkout roots never fall back to a different machine's registered folder",()=>{
  const {store}=connectedStore();
  store.selectedSessionId.set(null);
  store.machineFilter.set("all");
  expect(store.activeOrigin()).toBe("local");
  expect(store.activeCwd()).toBe("");
  store.machineFilter.set("a");
  expect(store.activeCwd()).toBe("/repo");
});

test("checkout roots follow the browsed registration across reordering until removal",async()=>{
  const {store,local}=connectedStore();
  store.selectedSessionId.set(null);
  store.machineFilter.set("local");
  local.emit({type:"daemon.info.result",machineId:"desk"});
  const a={machineId:"local",projectId:"a",name:"A",path:"/a"};
  const b={machineId:"local",projectId:"b",name:"B",path:"/b"};
  const list=(...projects:typeof a[])=>local.emit({type:"project.list.result",projects});
  list(a,b);
  expect(store.activeCwd()).toBe("/a");
  await store.loadDirectory("/b/src");
  list(b,a);
  expect(store.activeCwd()).toBe("/b/src");
  list(a,b);
  list(a);
  expect(store.currentDir()).toBe("/a");
});

test("checkout roots discard stale directory and Git replies after the last project disappears",async()=>{
  const {store,local}=connectedStore();
  store.selectedSessionId.set(null);
  store.machineFilter.set("local");
  let release!:()=>void;
  const delayed=new Promise<void>(resolve=>{release=resolve;});
  Object.assign(local,{
    listDir:async()=>{await delayed;return JSON.stringify({path:"/old",entries:[{name:"old",path:"/old/file"}]});},
    vcsStatus:async()=>{await delayed;return JSON.stringify({root:"/old",available:true,files:[{path:"old",status:"modified"}]});},
  });
  local.emit({type:"project.list.result",projects:[{machineId:"local",projectId:"old",path:"/old",name:"Old"}]});
  expect(store.currentDir()).toBe("/old");
  local.emit({type:"project.list.result",projects:[]});
  release();
  await new Promise(resolve=>setTimeout(resolve,0));
  expect(store.activeCwd()).toBe("");
  expect(store.dirEntries()).toEqual([]);
  expect(store.gitStatus().files).toEqual([]);
});

test("same-path machines keep late Git and mention suggestions with their original chat",async()=>{
  const {store,relay,summary}=connectedStore();
  store.remoteMachines.set([...store.remoteMachines(),{machineId:"b",name:"Beta",online:true,capabilities:[]}]);
  relay.emit({type:"project.list.result",sourceMachineId:"b",projects:[{projectId:"beta",machineId:"b",name:"Beta",path:"/repo"}]});
  relay.emit({type:"session.list.result",sourceMachineId:"b",sessions:[{...summary,machineId:"b",sessionId:"other"}]});
  let release!:()=>void;
  const delayed=new Promise<void>(done=>{release=done;});
  Object.assign(relay,{
    listDir:async(machine:string)=>{
      if(machine==="a") await delayed;
      return JSON.stringify({path:"/repo",entries:[{path:"/repo/"+machine,name:machine,isDir:false}]});
    },
    vcsStatus:async(machine:string)=>{
      if(machine==="a") await delayed;
      return JSON.stringify({root:"/repo",available:true,kind:"git",files:[{path:machine,status:"modified"}]});
    },
  });
  store.selectSession("chat");
  store.selectSession("other");
  await Promise.resolve();
  release();
  await delayed;
  await Promise.resolve();
  expect(store.activeSession()?.machineId).toBe("b");
  expect(store.gitStatus().files.map(f=>f.path)).toEqual(["b"]);
  expect(store.dirEntries().map(f=>f.name)).toEqual(["b"]);
  store.relayAccountId.set("different");
  expect(store.gitStatus().files).toEqual([]);
  expect(store.dirEntries()).toEqual([]);
});

test("same-path machines ignore late failures after refreshing the same chat",async()=>{
  const {store,relay}=connectedStore();
  let reject!:()=>void;
  const delayed=new Promise<string>((_,fail)=>{reject=()=>fail(Error("slow refusal"));});
  Object.assign(relay,{listDir:()=>delayed,vcsStatus:()=>delayed});
  store.selectSession("chat");
  Object.assign(relay,{
    listDir:async()=>JSON.stringify({path:"/repo",entries:[{path:"/repo/ready",name:"ready",isDir:false}]}),
    vcsStatus:async()=>JSON.stringify({available:true,root:"/repo",files:[{path:"ready",status:"modified"}]}),
  });
  store.refreshGitStatus();
  await store.loadDirectory("/repo");
  reject();
  await Promise.resolve();
  await Promise.resolve();
  expect(store.gitStatus().files.map(f=>f.path)).toEqual(["ready"]);
  expect(store.dirError()).toBeNull();
  expect(store.dirLoading()).toBe(false);
});

test("draft provider availability checks the selected machine before spawning and tolerates silent legacy hosts",async()=>{
  const {store,calls}=connectedStore();
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  store.draftText.set("keep this draft");
  store.remoteMachines.set([{machineId:"a",name:"Alpha",online:true,capabilities:["codex"]}]);
  await store.spawnNewSession();
  expect(calls).not.toContain("relay:spawn");
  expect(store.draftText()).toBe("keep this draft");
  expect(store.draftError()).toContain("Alpha cannot run Claude");
  store.remoteMachines.set([{machineId:"a",name:"Alpha",online:true,capabilities:[]}]);
  await store.spawnNewSession();
  expect(calls).toContain("relay:spawn");
  store.cancelDraft();
});

test("draft provider availability shows the local executable refusal without locking provider selection",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:1060,height:850});
  await app.type("id:draft-prompt-input","Hello");
  expect(app.enabled("id:spawn-submit-btn")).toBe(false);
  expect(app.texts()).toContain("Choose a model.");
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  await app.press("id:draft-model-claude-sonnet");
  expect(app.enabled("id:spawn-submit-btn")).toBe(true);
  await app.press("id:no-cli");
  expect(app.enabled("id:spawn-submit-btn")).toBe(false);
  expect(app.texts().join(" ")).toContain("No usable claude.exe at this path");
  await app.press("id:zh");
  expect(app.texts().some(t=>t.includes("无法运行 Claude") && t.includes("No usable claude.exe at this path"))).toBe(true);
  await app.press("id:draft-model-btn");
  await app.press("id:effort-models");
  expect(app.enabled("id:provider-claude")).toBe(false);
  expect(app.accessibility("id:provider-claude")?.description).toBe("Claude 不可用. No usable claude.exe at this path");
  await app.hover("id:provider-claude");
  await app.waitUntil(()=>app.layout("id:provider-claude")!.width>120);
  await app.waitUntil(()=>app.texts().includes("Claude 不可用. No usable claude.exe at this path"),{timeout:1200});
  await app.hover("id:models-back");
  await app.waitUntil(()=>app.layout("id:provider-claude")!.width<40);
  await app.press("id:provider-codex");
  await app.press("id:draft-model-codex-example");
  expect(app.texts().join(" ")).not.toContain("No usable claude.exe at this path");
  expect(app.enabled("id:spawn-submit-btn")).toBe(true);
});

test("draft provider availability is rechecked after attachment upload",async()=>{
  const {store,calls,relay}=connectedStore();
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  store.draftFiles.set([{id:"x",name:"image.png",bytes:3,payload:"AP+A"}]);
  let uploaded=false;
  Object.assign(relay,{uploadAttachment:async()=>{
    uploaded=true;
    store.remoteMachines.set([{machineId:"a",name:"Alpha",online:true,capabilities:["codex"]}]);
    return "/repo/image.png";
  }});
  await store.spawnNewSession("hello");
  expect(uploaded).toBe(true);
  expect(calls).not.toContain("relay:spawn");
  expect(store.draftFiles().length).toBe(1);
});

test("draft target uses the local child folder's registration rather than its project root",async()=>{
  const {store,local}=connectedStore();
  store.localProjects.set([
    {machineId:"local",projectId:"main",name:"Example",path:"/main"},
    {machineId:"local",projectId:"child",parentProjectId:"main",name:"Child",path:"/second"},
  ]);
  store.openNewChatDraft("/second","local");
  store.spawnVendor.set("claude");
  const starts:Record<string,unknown>[]=[];
  Object.assign(local,{spawnSession(raw:string) {starts.push(JSON.parse(raw));return "start";}});
  await store.spawnNewSession("hello");
  expect(starts[0]?.projectId).toBe("child");
  expect(starts[0]?.checkoutId).toBeUndefined();
  store.cancelDraft();
});

test("draft target keeps the selected project when a recent path has two checkouts",async()=>{
  const {store,relay,summary,starts}=sharedDraft();
  store.shared.workspaces.update(ws=>ws.map(w=>{
    const p=w.projects[0];
    const folder={...p.checkouts[1],path:"/second",daemonProjectId:"child",checkoutId:"selected"};
    return {...w,projects:[
      {...p,projectId:"other",name:"Other",checkouts:[{...folder,projectId:"other",checkoutId:"wrong"}]},
      {...p,checkouts:[...p.checkouts,folder]},
    ]};
  }));
  relay.emit({type:"session.list.result",sourceMachineId:"b",sessions:[
    {...summary,sessionId:"recent",machineId:"b",cwd:"/second",projectId:"child"},
  ]});
  const chip=store.recentFolders()[0];
  expect(chip.path).toBe("/second");
  store.chooseRecentFolder({...chip,machineId:"a"});
  expect(store.spawnCwd()).toBe("/repo");
  store.chooseRecentFolder(chip);
  await store.spawnNewSession();
  expect([starts[0]?.machineId,starts[0]?.orgProjectId,starts[0]?.checkoutId]).toEqual(["b","org","selected"]);
  store.cancelDraft();
});

test("draft target keeps the prompt and selected checkout when the host drops before dispatch",async()=>{
  const {store,relay,starts}=sharedDraft();
  const send=relay.spawnSession;
  Object.assign(relay,{spawnSession(){throw Error("The selected machine is not connected.");}});
  await store.spawnNewSession();
  expect(store.draftError()).toBe("The selected machine is not connected.");
  expect(store.draftText()).toBe("hello");
  Object.assign(relay,{spawnSession:send});
  await store.spawnNewSession();
  expect(starts.map(s=>[s.machineId,s.projectId,s.checkoutId])).toEqual([["b","beta","second"]]);
  store.cancelDraft();
});

test("draft target carries the selected machine's project and checkout for identical paths",async()=>{
  const {store,starts}=sharedDraft();
  await store.spawnNewSession();
  expect(starts.length).toBe(1);
  expect([starts[0].machineId,starts[0].projectId,starts[0].checkoutId,starts[0].orgProjectId])
    .toEqual(["b","beta","second","org"]);
  store.cancelDraft();
});

test("draft target survives reconnect when another workspace takes its host at the same path",async()=>{
  const {store,relay,starts}=sharedDraft();
  const relayUrl="https://work.invalid";
  store.relayAccountId.set("one");
  store.relayUrl.set(relayUrl);
  store.relayAccounts.set([{accountId:"one",relayUrl,userId:"me",displayName:"Alice",signedOut:false,hasSecretKey:true}]);
  store.spawnVendor.set("claude");
  store.draftText.set("continue here");
  let moved=false;
  Object.assign(relay,{
    connectAccount:async()=>JSON.stringify({accountId:"one",relayUrl,machines:store.remoteMachines()}),
    orgTree:async()=>JSON.stringify({workspaces:store.shared.workspaces()}),
    machineAccess:async()=>JSON.stringify(["a","b"].map(machineId=>({
      machineId,permission:"write",projectWorkspaceId:moved && machineId==="b"?"other":"w",
    }))),
  });
  await store.shared.loadAccess();
  relay.emit({type:"nsh.relay.state",state:"disconnected"});
  moved=true;
  await store.outage.retry();
  expect(store.relayState()).toBe("connected");
  expect(store.sidebarHosts().map(m=>m.machineId)).toEqual(["a"]);
  await store.spawnNewSession();
  expect(starts.length).toBe(0);
  expect(store.draftText()).toBe("continue here");
  moved=false;
  await store.shared.loadAccess();
  await store.spawnNewSession();
  expect([starts[0]?.machineId,starts[0]?.checkoutId]).toEqual(["b","second"]);
  store.cancelDraft();
});

test("draft target holds the prompt while its online host belongs to another workspace",async()=>{
  const {store,starts}=sharedDraft();
  const machines=store.remoteMachines();
  store.remoteMachines.set(machines.map(m=>m.machineId==="b"?{...m,workspaceId:"another"}:m));
  await store.spawnNewSession();
  expect(starts.length).toBe(0);
  expect(store.draftText()).toBe("hello");
  store.remoteMachines.set(machines);
  await store.spawnNewSession();
  expect(starts[0]?.machineId).toBe("b");
  expect(starts[0]?.checkoutId).toBe("second");
  store.cancelDraft();
});

test("draft target refuses a vanished model unless the host offers a default",async()=>{
  const {store,starts}=sharedDraft();
  store.draftModel.set("old");
  store.catalogs.set(new Map([["relay:b",[{vendor:"claude",id:"new",label:"New"}]]]));
  await store.spawnNewSession();
  expect(starts.length).toBe(0);
  expect(store.draftError()).toBe("Choose a model.");
  expect(store.draftText()).toBe("hello");
  store.catalogs.set(new Map([["relay:b",[{vendor:"claude",id:"default",label:"Default"}]]]));
  await store.spawnNewSession();
  expect(starts.length).toBe(1);
  expect(starts[0].model).toBeNull();
  store.cancelDraft();
});

test("draft target keeps attachments and asks for a model when the catalog changes during upload",async()=>{
  const {store,relay,starts}=sharedDraft();
  store.draftFiles.set([{id:"x",name:"image.png",bytes:3,payload:"AP+A"}]);
  Object.assign(relay,{uploadAttachment:async()=>{
    store.catalogs.set(new Map([["relay:b",[{vendor:"claude",id:"new",label:"New"}]]]));
    return "/repo/image.png";
  }});
  await store.spawnNewSession();
  expect(starts.length).toBe(0);
  expect(store.draftError()).toBe("Choose a model.");
  expect(store.draftFiles().length).toBe(1);
  expect(store.draftText()).toBe("hello");
});

test("draft target registers an unbound shared checkout on its host before spawning",async()=>{
  const {store,relay,starts}=sharedDraft(false);
  Object.assign(relay,{registerFolder(machineId:string,path:string,requestId:string) {
    relay.emit({type:"project.lifecycle",change:"added",requestId,sourceMachineId:machineId,
      project:{machineId,projectId:"new",name:"New",path}});
  }});
  await store.spawnNewSession();
  expect(starts[0]?.projectId).toBe("new");
  expect(starts[0]?.checkoutId).toBe("second");
  store.cancelDraft();
});

test("draft target registration ignores a cancelled draft and refuses a replaced checkout",async()=>{
  for (const cancel of [false,true]) {
    const {store,relay,replace,starts}=sharedDraft(false);
    Object.assign(relay,{registerFolder(machineId:string,path:string,requestId:string) {
      if (cancel) store.cancelDraft();
      else replace();
      relay.emit({type:"project.lifecycle",change:"added",requestId,sourceMachineId:machineId,
        project:{machineId,projectId:"new",name:"New",path}});
    }});
    await store.spawnNewSession();
    expect(starts.length).toBe(0);
    expect(store.draftText()).toBe(cancel?"":"hello");
    if (cancel) expect(store.draftError()).toBeNull();
    else expect(store.draftError()?.includes("changed")).toBe(true);
  }
});

test("draft target replacement at the same path during upload keeps the prompt and stops dispatch",async()=>{
  const {store,relay,replace,starts}=sharedDraft();
  store.draftFiles.set([{id:"x",name:"image.png",bytes:3,payload:"AP+A"}]);
  Object.assign(relay,{uploadAttachment:async()=>{replace();return "/repo/image.png";}});
  await store.spawnNewSession();
  expect(starts.length).toBe(0);
  expect(store.draftError()?.includes("changed")).toBe(true);
  expect(store.draftText()).toBe("hello");
  expect(store.draftFiles().length).toBe(1);
});

test("an explicit folder from another machine cannot start a chat even after a registry refresh", async () => {
  const {store, calls, relay} = connectedStore();
  relay.emit({type:"project.list.result",sourceMachineId:"b",projects:[
    {projectId:"beta",machineId:"b",name:"Beta",path:"/other"},
  ]});
  store.openNewChatDraft("/other","a");
  store.spawnVendor.set("claude");
  expect(store.spawnCwd()).toBe("");
  await store.spawnNewSession("wrong host");
  store.openNewChatDraft("/repo","a");
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[]});
  await store.spawnNewSession("removed");
  expect(calls.length).toBe(0);
});

test("creating a project from a draft returns to that prompt with the new folder picker open", async () => {
  const app = await open("./Controls.fixture.tsx", {platform:"windows",width:930,height:860});
  await app.type("id:draft-prompt-input","Keep this prompt");
  await app.press("id:draft-project-btn");
  await app.press("id:draft-add-project");
  await app.type("id:project-path","C:/Fresh");
  await app.press("id:projects-submit");
  await app.wait(60);
  expect(app.layout("id:draft-session-pane") === null).toBe(false);
  expect(app.texts()).toContain("Fresh");
  expect(app.texts()).toContain("C:/Fresh");
  await app.press("id:draft-folder-0");
  expect(app.value("id:draft-prompt-input")).toBe("Keep this prompt");
});

test("draft Add folder keeps the prompt and candidate after declining a move from another project",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:930,height:860});
  await app.type("id:draft-prompt-input","Keep this prompt");
  await app.press("id:draft-folder-btn");
  await app.press("id:draft-add-folder");
  await app.type("id:project-path","C:/assets/subfolder");
  await app.press("id:stage-folder");
  await app.waitFor("id:decline-move");
  expect(app.texts()).toContain("C:/assets is already part of Design.");
  await app.press("id:decline-move");
  expect(app.value("id:project-path")).toBe("C:/assets/subfolder");
  await app.press("id:draft-cancel-add");
  expect(app.value("id:draft-prompt-input")).toBe("Keep this prompt");
  expect(app.texts()).toContain("C:/work/kax");
});

test("draft Add folder can correct the location despite an unavailable saved provider and names failed paths",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:930,height:860});
  await app.keyboard.press("f5");
  await app.press("id:zh");
  await app.press("id:draft-folder-btn");
  await app.press("id:draft-add-folder");
  await app.type("id:project-path","C:/denied/{{message}}");
  await app.press("id:stage-folder");
  await app.waitFor("text:无法添加 C:/denied/{{message}}：Access denied");
  expect(app.value("id:project-path")).toBe("C:/denied/{{message}}");
  await app.keyboard.press("escape");
  await app.waitFor("id:draft-folder-0");
  await app.press("id:draft-add-folder");
  await app.type("id:project-path","C:/correct");
  await app.press("id:stage-folder");
  await app.waitFor("text:C:/correct");
  expect(app.texts()).toContain("The saved provider is unavailable. Choose a provider to continue.");
});

test("draft Add folder stays blocked when a different daemon takes over the endpoint",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:930,height:860});
  await app.keyboard.press("f9");
  await app.waitFor("text:The local machine has changed.");
  await app.press("id:draft-folder-btn");
  expect(app.layout("id:draft-add-folder")).toBeNull();
});

test("draft Add folder returns to the same project and selects the confirmed registration", async () => {
  const app = await open("./Controls.fixture.tsx", {platform:"windows",width:930,height:860});
  await app.type("id:draft-prompt-input","Keep this prompt");
  await app.press("id:draft-folder-btn");
  await app.press("id:draft-add-folder");
  expect(app.texts()).toContain("Add a folder to My app");
  await app.type("id:project-path","C:/NewFolder/subfolder");
  await app.press("id:stage-folder");
  await app.wait(60);
  expect(app.texts()).toContain("My app");
  expect(app.texts()).toContain("C:/NewFolder");
  expect(app.value("id:draft-prompt-input")).toBe("Keep this prompt");
});

test("draft attachments explain a missing folder from the keyboard and ignore Enter",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:920,height:880});
  let picked=false;
  app.onPick(()=>{picked=true;return [];});
  await app.press("id:draft-clear-folder");
  await app.type("id:draft-prompt-input","read");
  await app.keyboard.press("tab");
  await app.waitFor("text:Choose a folder first - attached files are saved in it.");
  await app.keyboard.press("enter");
  expect(picked).toBe(false);
});

test("a folder with a newline still supports a text-only draft",async()=>{
  const {store,relay,calls}=connectedStore();
  const path="/repo/one\ntwo";
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[{projectId:"beta",machineId:"a",name:"Beta",path}]});
  store.openNewChatDraft(path,"a");
  store.spawnVendor.set("claude");
  store.draftText.set("hello");
  expect(store.draftAttachmentBlock()).toBe("Files cannot be attached to this folder.");
  await store.spawnNewSession();
  expect(calls.join()).toBe("relay:spawn");
});

test("draft attachments stay pending when switching to a folder that cannot represent file paths",async()=>{
  const {store,relay,calls}=connectedStore();
  const invalid="/repo/one\ntwo";
  relay.emit({type:"project.list.result",sourceMachineId:"a",projects:[
    {projectId:"alpha",machineId:"a",name:"Alpha",path:"/repo"},
    {projectId:"beta",machineId:"a",name:"Beta",path:invalid},
  ]});
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  store.draftText.set("read this");
  store.draftFiles.set([{id:"x",name:"image.png",bytes:3,payload:"AP+A"}]);
  const original=store.draftProject();
  store.chooseDraftLocation(store.draftGroups().find(p=>p.root.projectId==="beta")!,invalid);
  await store.spawnNewSession();
  expect(store.draftError()).toBe("Files cannot be attached to this folder.");
  expect(calls.length).toBe(0);
  expect(store.draftFiles().length).toBe(1);
  store.chooseDraftLocation(original,"/repo");
  await store.spawnNewSession();
  expect(calls.join()).toBe("relay:a:/repo:image.png:AP+A,relay:spawn");
});

test("a draft uploads binary attachments only at send time, on the selected host, before spawning", async () => {
  const {store, calls, relay, summary} = connectedStore();
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  store.draftText.set("read it");
  store.draftFiles.set([{id:"x",name:"image.png",bytes:3,payload:"AP+A"}]);
  expect(calls.length).toBe(0);
  await store.spawnNewSession();
  expect(calls.join()).toBe("relay:a:/repo:image.png:AP+A,relay:spawn");
  relay.emit({type:"session.lifecycle",change:"created",sourceMachineId:"a",requestId:"start",sessionId:"new",summary:{...summary,sessionId:"new"}});
  expect(calls[3]).toBe("relay:read it\n\n/repo/.kax/attachments/test-image.png");
  expect(store.draftFiles().length).toBe(0);
});

test("video references keep the original filename as data and use the selected machine's staged path",async()=>{
  const {store,calls,relay,roster}=connectedStore();
  roster({cwd:"C:/work"});
  const name='say "hello"\nagain.MOV';
  store.composerDraft.set("review");
  store.composerFiles.set([
    {id:"x",name:"notes.txt",bytes:1,payload:"QQ=="},
    {id:"v",name,bytes:3,payload:"AP+A"},
  ]);
  relay.uploadAttachment=async(_machine,cwd,file)=>cwd+"/"+(file===name?"original.mov":file);
  expect(calls.length).toBe(0);
  expect(await store.sendMessage()).toBe(true);
  expect(calls.join()).toBe('relay:review\n\nC:\\work\\notes.txt\nVideo reference: "say \\"hello\\"\\nagain.MOV" (3 bytes; source: user-supplied file).\nC:\\work\\original.mov\nThis is a file reference only; no native video input or extracted frames were sent. Video analysis requires tools available to the agent.');
});

test("video reference shows the source and file-only notice and removes only the chosen attachment",async()=>{
  const app=await open("./Video.fixture.tsx",{platform:"windows",width:690,height:480});
  expect(app.texts()).toContain("Source: clip.mp4 · 3 bytes · user-supplied file");
  expect(app.texts().join()).toContain("No native video input or frames are sent");
  await app.press("id:zh");
  expect(app.texts()).toContain("来源：clip.mp4 · 3 字节 · 用户提供的文件");
  expect(app.accessibility("id:remove-attachment-clip")?.label).toBe("移除 clip.mp4");
  await app.press("id:remove-attachment-clip");
  expect(app.texts()).toContain("1 selected");
  expect(app.texts()).toContain("notes.txt");
  expect(app.texts().join()).not.toContain("clip.mp4");
});

test("video reference in a new draft also recognizes a MIME-only clip",async()=>{
  const {store,calls,relay,summary}=connectedStore();
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  store.draftFiles.set([{id:"v",name:"clip",type:"video/mp4",bytes:1,payload:"QQ=="}]);
  expect(calls.length).toBe(0);
  await store.spawnNewSession();
  relay.emit({type:"session.lifecycle",change:"created",sourceMachineId:"a",requestId:"start",sessionId:"new",summary:{...summary,sessionId:"new"}});
  expect(calls[3]).toContain('relay:Video reference: "clip" (1 bytes; source: user-supplied file).\n/repo/.kax/attachments/test-clip\n');
});

test("a refused attachment write retains the prompt and files and never spawns", async () => {
  const {store, relay, calls} = connectedStore();
  store.openNewChatDraft("/repo","a");
  store.spawnVendor.set("claude");
  relay.uploadAttachment = async () => { throw new Error("Disk full"); };
  store.draftText.set("read it");
  store.draftFiles.set([{id:"x",name:"image.png",bytes:3,payload:"AP+A"}]);
  await store.spawnNewSession();
  expect(calls.length).toBe(0);
  expect(store.draftFiles().length).toBe(1);
  expect(store.draftText()).toBe("read it");
  expect(store.draftError()).toContain("Disk full");
});

test("a late attachment upload cannot send to another chat or clear the original prompt", async () => {
  const {store, relay, calls} = connectedStore();
  store.composerDraft.set("notes");
  store.composerFiles.set([{id:"f",name:"notes.txt",payload:"QQ==",bytes:1}]);
  let finish!: (path:string) => void;
  relay.uploadAttachment = () => new Promise(resolve => { finish = resolve; });
  const pending = store.sendMessage();
  store.selectedSessionId.set("different");
  finish("/repo/.kax/attachments/notes.txt");
  expect(await pending).toBe(false);
  expect(calls.length).toBe(0);
  store.selectedSessionId.set("chat");
  expect(store.composerDraft()).toBe("notes");
  expect(store.composerFiles().length).toBe(1);
});

test("force stop requires a correlated failed graceful takeover of the same occupant", () => {
  const {store, relay, roster, calls} = connectedStore();
  const occupied = (pid:number) => roster({state:"occupied",occupant:{kind:"process",pid,processName:"Agent"}});
  occupied(12);
  const first = store.takeover.target()!;
  store.takeover.confirm(first,true);
  expect(calls.length).toBe(0);
  store.takeover.confirm(first,false);
  store.takeover.confirm(first,false);
  expect(calls.join()).toBe("relay:normal");
  const stopFailed = {type:"session.event",sessionId:"chat",sourceMachineId:"a",requestId:"take-1",
    event:{kind:"error",data:{message:"Still running",takeover:"stopFailed"}}};
  relay.emit({...stopFailed,sourceMachineId:"b"});
  store.takeover.confirm(first,true);
  expect(calls.length).toBe(1);
  relay.emit(stopFailed);
  expect(store.takeover.canForce()).toBe(true);
  occupied(13);
  store.takeover.confirm(first,true);
  expect(calls.length).toBe(1);
  expect(store.takeover.canForce()).toBe(false);
  const next = store.takeover.target()!;
  store.takeover.confirm(next,false);
  relay.emit({...stopFailed,requestId:"take-2"});
  store.takeover.confirm(next,true);
  relay.emit({...stopFailed,requestId:"take-3"});
  expect(calls.join()).toBe("relay:normal,relay:normal,relay:force");
  expect(store.takeover.canForce()).toBe(false);
});

test("an observer cannot take over even with a confirmation opened before access changed", () => {
  const {store, relay, roster, calls} = connectedStore();
  roster({state:"occupied",occupant:{kind:"unnamed"}});
  const target = store.takeover.target()!;
  relay.emit({type:"presence",sourceMachineId:"a",sessionId:"chat",viewers:[{userId:"me",role:"observer"}]});
  store.takeover.confirm(target,false);
  expect(calls.length).toBe(0);
});

test("the occupied fork opens a separate chat dialog and cancel leaves the writer alone", async () => {
  const app = await open("./Occupied.fixture.tsx", {platform:"windows",width:900,height:720});
  expect(app.texts().includes("Ask for approval")).toBe(false);
  await app.press("id:occupied-fork");
  expect(app.texts()).toContain("Branch in new chat");
  await app.press("id:branch-cancel");
  expect(app.texts()).toContain("Idle");
  await app.press("id:occupied-fork");
  await app.press("id:branch-submit");
  expect(app.texts()).toContain("Branched");
});

test("occupied settings omit absent policies, ignore pending picks and read Claude permission metadata",async()=>{
  const app=await open("./Occupied.fixture.tsx",{platform:"windows",width:900,height:720});
  await app.press("id:mirror-claude");
  expect(app.layout("id:composer-permission-btn")).toBeNull();
  expect(app.layout("id:composer-native-approval-policy")).toBeNull();
  expect(app.enabled("id:composer-model-btn")).toBe(false);
  await app.hover("id:composer-model-btn");
  await app.waitUntil(()=>app.texts().includes("This session cannot be written to from here."),{timeout:1200});
  expect(app.accessibility("id:composer-model-btn")?.description).toBe("This session cannot be written to from here.");
  expect(app.texts()).toContain("Default");
  expect(app.texts()).toContain("active");
  expect(app.texts().includes("Takes effect next turn")).toBe(false);
  await app.press("id:mirror-policy");
  expect(app.enabled("id:composer-permission-btn")).toBe(false);
  expect(app.texts()).toContain("Full access");
});

test("occupied settings show the writer's read-only policy, model and effort until the chat is released",async()=>{
  const app=await open("./Occupied.fixture.tsx",{platform:"windows",width:900,height:720});
  expect(app.texts()).toContain("on-request");
  expect(app.enabled("id:composer-native-approval-policy")).toBe(false);
  expect(app.texts()).toContain("recorded-model");
  expect(app.texts()).toContain("High");
  await app.press("id:work");
  expect(app.layout("id:composer-native-approval-policy")).toBeNull();
  expect(app.texts()).toContain("Ask for approval");
});

test("occupied composer names the process before a stop and asks again before escalation", async () => {
  const app = await open("./Occupied.fixture.tsx", {platform:"windows",width:900,height:720});
  expect(app.texts()).toContain("This session is running in another program.");
  await app.press("id:occupied-retry");
  expect(app.texts()).toContain("Checked");
  await app.press("id:occupied-takeover");
  expect(app.texts()).toContain("It is being run by Writer, process 123.");
  await app.press("id:takeover-cancel");
  expect(app.texts()).toContain("Checked");
  await app.press("id:occupied-takeover");
  await app.press("id:takeover-confirm");
  expect(app.texts()).toContain("Asked");
  await app.press("id:refuse");
  await app.press("id:occupied-takeover");
  expect(app.texts()).toContain("Force stop this process?");
  await app.press("id:takeover-confirm");
  expect(app.texts()).toContain("Forced");
  await app.press("id:refuse");
  expect(app.texts().includes("Force stop")).toBe(false);
});

test("an unnamed lock cannot be force-stopped and read-only child sessions never offer takeover", () => {
  const {store, relay, roster, calls} = connectedStore();
  roster({state:"occupied",occupant:{kind:"unnamed"}});
  store.takeover.confirm(store.takeover.target()!,false);
  relay.emit({type:"session.event",sourceMachineId:"a",sessionId:"chat",requestId:"take-1",
    event:{kind:"error",data:{message:"No PID",takeover:"stopFailed"}}});
  expect(store.takeover.canForce()).toBe(false);
  roster({state:"occupied",parentSessionId:"parent"});
  expect(store.takeover.target()).toBeNull();
  expect(calls.join()).toBe("relay:normal");
});

test("Summary diff replies require the sending machine and the original chat",async()=>{
  const {store,relay}=connectedStore();
  store.draftMode.set(false);
  let next=0;
  Object.assign(relay,{sectionDiff:()=>"diff-"+(++next)});
  const send=()=>store.readSectionDiff(new AbortController().signal,"working",4096);
  const reply=(sourceMachineId:string)=>relay.emit({type:"vcs.diff.result",requestId:"diff-"+next,
    sessionId:"chat",sourceMachineId,target:"working",files:[],truncated:false,error:sourceMachineId});
  const first=send();
  reply("east");
  reply("a");
  expect((await first).error).toBe("a");
  const second=send().then(()=>false,()=>true);
  store.selectedSessionId.set("another-chat");
  reply("a");
  expect(await second).toBe(true);
});

test("draft location clear returns keyboard focus to the matching picker in Chinese",async()=>{
  const app=await open("./Controls.fixture.tsx",{platform:"windows",width:620,height:730});
  await app.press("id:zh");
  await app.press("id:draft-clear-folder");
  await app.keyboard.press("enter");
  expect(app.layout("id:draft-folder-0")).not.toBeNull();
  await app.keyboard.press("escape");
  await app.press("id:draft-clear-project");
  await app.keyboard.press("enter");
  expect(app.layout("id:draft-project-0")).not.toBeNull();
  expect(app.texts()).toContain("\u6dfb\u52a0\u9879\u76ee");
  await app.press("id:draft-project-1");
  await app.press("id:draft-project-btn");
  await app.keyboard.press("enter");
  expect(app.layout("id:draft-project-1")).toBeNull();
  expect(app.texts()).toContain("Design");
  await app.press("id:draft-folder-btn");
  await app.press("id:draft-folder-1");
  await app.press("id:draft-folder-btn");
  await app.keyboard.press("enter");
  expect(app.layout("id:draft-folder-1")).toBeNull();
  expect(app.texts()).toContain("C:/assets");
});

test("Godot diagnosis opens machine settings, saves a path and preserves retired values and secrets",async()=>{
  const app=await open("./PluginConfig.fixture.tsx",{platform:"windows",width:940,height:1250});
  await app.wait(120);
  expect(app.texts().join(" ")).toContain("2 Godot installs were found; Play will use C:/Godot/4.5.exe");
  await app.press("id:env-plugin-store");
  await app.press("id:plugin-config-demo.play");
  await app.wait(100);
  expect(app.texts()).toContain("retired");
  expect(app.texts()).toContain("Set. Leave blank to keep it.");
  await app.press("id:detected-godotPath-1");
  await app.press("id:save-config");
  await app.wait(100);
  expect(app.texts()).toContain("desk:C:/Godot/4.6.exe:retired:keep");
  await app.type("id:plugin-setting-demo.play-token","replacement");
  await app.press("id:clear-token");
  await app.press("id:save-config");
  await app.wait(100);
  expect(app.texts()).toContain("desk:C:/Godot/4.6.exe:retired:clear");
  await app.press("id:back-home");
  await app.wait(100);
  expect(app.layout("id:env-plugin-store")).toBeNull();
});

test("remote plugin settings ignore another machine and lock on loss of management access",async()=>{
  const app=await open("./PluginConfig.fixture.tsx",{platform:"windows",width:940,height:1200});
  await app.press("id:worker");
  await app.press("id:plugin-config-demo.play");
  await app.wait(100);
  expect(app.texts()).toContain("Found on this machine. Save to keep it.");
  expect(app.texts()).not.toContain("wrong-machine");
  expect(app.enabled("id:save-config")).toBe(true);
  await app.press("id:revoke");
  expect(app.enabled("id:save-config")).toBe(false);
  expect(app.texts()).toContain("Only the machine's owner can change these settings.");
  expect(app.texts()).not.toContain("remote write");
});

test("plugin store keeps usable packages and scopes the not-loaded expander to its machine",async()=>{
  const app=await open("./PluginInstall.fixture.tsx",{platform:"windows",width:1040,height:900});
  await app.press("id:broken");
  expect(app.texts()).toContain("NOT LOADED");
  expect(app.texts()).toContain("Paint");
  expect(app.enabled("id:disable-demo.paint")).toBe(false);
  expect(app.enabled("id:uninstall-demo.paint")).toBe(false);
  expect(app.texts()).toContain("Unknown 19");
  expect(app.texts()).not.toContain("Unknown 20");
  expect(app.texts()).toContain("And 1 more entry that could not be read.");
  expect(app.texts()).toContain("desk/p19");
  expect(app.texts()).not.toContain("desk/p20");
  await app.press("id:plugin-store-broken-more");
  expect(app.texts()).toContain("desk/p21");
  await app.press("id:plugin-machine");
  await app.press("id:plugin-machine-worker");
  expect(app.enabled("id:disable-demo.paint")).toBe(true);
  expect(app.texts()).toContain("worker/p19");
  expect(app.texts()).not.toContain("worker/p21");
  expect(app.texts()).not.toContain("desk/p19");
  await app.press("id:broken-remove-worker/p0");
  expect(app.texts()).toContain("worker/p0 will be removed from Worker.");
  await app.press("id:broken-cancel");
  expect(app.texts()).not.toContain("worker:worker/p0");
  await app.press("id:broken-remove-worker/p0");
  await app.keyboard.press("f6");
  expect(app.layout("id:broken-confirm")).toBeNull();
  await app.press("id:broken-remove-worker/p0");
  await app.press("id:broken-confirm");
  await app.wait(100);
  expect(app.texts()).toContain("worker:worker/p0");
  expect(app.texts()).not.toContain("worker/p0");
  expect(app.texts()).toContain("A plugin");
  expect(app.texts()).not.toContain("Invalid package response.");
});

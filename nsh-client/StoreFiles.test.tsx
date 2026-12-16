import { expect, open, test } from "nsh/test";

test("pinned Files offers registered folders on the sidebar machine, independently of the active project",async()=>{
  const app=await open("./SessionFiles.fixture.tsx",{platform:"windows",width:1200,height:720});
  await app.press("id:sidebar");
  expect(app.layout("id:pinned-files")).toBeNull();
  await app.press("id:shop");
  expect(app.enabled("id:plugin-pin-files")).toBe(false);
  await app.keyboard.press("escape");
  await app.press("id:info");
  await app.press("id:shop");
  await app.press("id:plugin-pin-files");
  await app.keyboard.press("escape");
  await app.press("id:pinned-files");
  expect(app.texts()).toContain("/other");
  await app.keyboard.press("escape");
  expect(app.layout("id:plugin-target-0")).toBeNull();
  await app.press("id:zh-files");
  expect(app.texts()).toContain("插件");
  await app.press("id:pinned-files");
  expect(app.texts()).toContain("选择机器和目录");
  await app.press("id:plugin-target-1");
  await app.waitFor("id:entry-main.ts");
  expect(app.texts()).toContain("local:local:/docs");
  await app.press("id:block");
  expect(app.layout("id:pinned-files")).toBeNull();
  await app.press("id:enable");
  await app.hover("id:pinned-files");
  await app.press("id:unpin-files");
  expect(app.layout("id:pinned-files")).toBeNull();
});

test("pinned Files stays on the chosen installation and won't open offline",async()=>{
  const app=await open("./SessionFiles.fixture.tsx",{platform:"windows",width:1200,height:720});
  await app.press("id:sidebar");
  await app.press("id:team");
  await app.press("id:plugin-machine");
  await app.press("id:plugin-machine-east");
  await app.press("id:plugin-pin-files");
  await app.keyboard.press("escape");
  await app.press("id:sidebar-west");
  expect(app.layout("id:pinned-files")).toBeNull();
  await app.press("id:sidebar-east");
  await app.press("id:offline");
  expect(app.enabled("id:pinned-files")).toBe(false);
  await app.press("id:offline");
  await app.press("id:pinned-files");
  await app.waitFor("id:entry-main.ts");
  expect(app.texts()).toContain("relay:east:C:/Repo");
});

test("a project Files tab waits through offline, resumes, and opens its own Store after disable",async()=>{
  const app=await open("./SessionFiles.fixture.tsx",{platform:"windows",width:1100,height:720});
  await app.press("id:team");
  await app.press("id:plugin-machine");
  await app.press("id:plugin-machine-east");
  await app.press("id:plugin-open-files");
  await app.waitFor("id:entry-main.ts");
  await app.press("id:offline");
  expect(app.texts()).toContain("Waiting for east to come online.");
  expect(app.layout("id:files-store")).toBeNull();
  await app.press("id:offline");
  await app.waitFor("id:entry-main.ts");
  await app.press("id:disable-east");
  expect(app.texts()).toContain("Files is turned off on east.");
  await app.press("id:files-store");
  expect(app.texts()).toContain("Extend KAX on east with editors, widgets and services.");
  await app.keyboard.press("escape");
  await app.press("id:files-close");
  expect(app.layout("id:files-close")).toBeNull();
});

test("Store Files chooses only active project folders and keeps its checkout across chats until unregistered",async()=>{
  const app=await open("./SessionFiles.fixture.tsx",{platform:"windows",width:1200,height:720});
  await app.press("id:shop");
  await app.press("id:plugin-open-files");
  expect(app.texts()).toContain("/repo");
  expect(app.texts()).toContain("/docs");
  expect(app.texts()).not.toContain("/other");
  await app.press("id:plugin-target-1");
  await app.waitFor("id:entry-main.ts");
  expect(app.texts()).toContain("local:local:/docs");
  await app.press("id:info");
  await app.press("id:switch");
  await app.press("id:files-refresh");
  await app.waitFor("id:entry-main.ts");
  expect(app.texts()).toContain("local:local:/docs");
  await app.press("id:forget");
  expect(app.layout("id:entry-main.ts")).toBeNull();
  expect(app.texts()).toContain("Files needs a project on this machine to open.");
  await app.press("id:uninstall");
  expect(app.texts()).toContain("Files はインストールされていません。");
  expect(app.enabled("id:files-store")).toBe(true);
});

test("Files reports an ended subagent instead of waiting for it to reconnect",async()=>{
  const app=await open("./SessionFiles.fixture.tsx",{platform:"windows",width:1200,height:720});
  await app.press("id:enable");
  await app.press("id:open-files-btn");
  await app.waitFor("id:entry-main.ts");
  await app.press("id:ended");
  expect(app.texts()).toContain("The chat this tab belonged to has ended.");
  await app.press("id:register");
  await app.press("id:files-reopen");
  await app.waitFor("id:entry-main.ts");
  await app.press("id:switch");
  expect(app.enabled("id:files-refresh")).toBe(true);
});

test("a missing chat keeps the tab and explains a refused reopen until the folder is registered",async()=>{
  const app=await open("./SessionFiles.fixture.tsx",{platform:"windows",width:1200,height:720});
  await app.press("id:enable");
  await app.press("id:open-files-btn");
  await app.waitFor("id:entry-main.ts");
  await app.press("id:missing");
  await app.press("id:files-reopen");
  expect(app.texts()).toContain("Could not open the plugin. Please try again.");
  await app.press("id:register");
  await app.press("id:files-reopen");
  await app.waitFor("id:entry-main.ts");
});

test("Store Files cancels the folder chooser and rechecks eligibility",async()=>{
  const app=await open("./SessionFiles.fixture.tsx",{platform:"windows",width:1100,height:720});
  await app.press("id:shop");
  await app.press("id:plugin-open-files");
  await app.keyboard.press("escape");
  expect(app.layout("id:plugin-target-0")).toBeNull();
  expect(app.enabled("id:plugin-open-files")).toBe(true);
  await app.keyboard.press("escape");
  expect(app.layout("id:workspace-dialog-close")).toBeNull();
  await app.press("id:block");
  expect(app.layout("id:open-files-btn")).toBeNull();
});

test("a shared project's identical path on another machine opens on the selected host",async()=>{
  const app=await open("./SessionFiles.fixture.tsx",{platform:"windows",width:1100,height:720});
  await app.press("id:team");
  await app.press("id:plugin-machine");
  await app.press("id:plugin-machine-east");
  await app.press("id:plugin-open-files");
  await app.waitFor("id:entry-main.ts");
  expect(app.texts()).toContain("relay:east:C:/Repo");
  await app.press("id:entry-main.ts");
  await app.keyboard.press("enter");
  await app.waitUntil(()=>app.texts().includes("relay:east:C:/Repo/main.ts"));
});

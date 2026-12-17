import { expect, open, test } from "nsh/test";

test("a newly connected machine cannot inherit an unaddressed project folder",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:empty-hosts");
  await app.type("id:new-project-name","Studio");
  await app.type("id:project-path","/not-yet-assigned");
  await app.press("id:connect-beta");
  expect(app.enabled("id:projects-submit")).toBe(false);
  expect(app.enabled("id:stage-folder")).toBe(false);
  await app.press("id:project-machine");
  await app.press("id:project-machine-b");
  expect(app.value("id:project-path")).toBe("/not-yet-assigned");
  await app.press("id:projects-submit");
  await app.waitUntil(()=>app.texts().includes("create:Studio,b:/not-yet-assigned"));
});

test("a shared project still names the selected machine after it disappears",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:shared");
  await app.type("id:project-path","/alpha");
  await app.press("id:disconnect-alpha");
  expect(app.texts()).toContain("Alpha is no longer connected. Pick another machine.");
});

for (const first of ["src","test","linked","nested"]) test("import handles refresh and clears results across machines: "+first,async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:manage");
  await app.press("id:repo-folders-"+first);
  await app.press("id:import");
  await app.press("id:import-all");
  await app.press("id:import-selected");
  await app.waitUntil(()=>app.texts().some(t=>t.startsWith("Imported folders:")));
  expect(app.texts()).toContain("Added 1 project.");
  expect(app.texts()).toContain("Imported folders: 1");
  expect(app.texts().some(t=>t.includes("Not added:"))).toBe(first==="nested");
  await app.press("id:replace-host");
  expect(app.texts().some(t=>t.includes("Not added:"))).toBe(false);
  expect(app.texts()).not.toContain("Added 1 project.");
  expect(app.texts()).not.toContain("Imported folders: 1");
});

test("project Browse follows the connected daemon and drops selections from its previous address",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.press("id:project-browse");
  await app.press("id:custom-daemon");
  await app.press("id:complete");
  await app.waitUntil(()=>app.texts().includes("settled"));
  expect(app.layout("id:unstage-0")).toBeNull();
  await app.press("id:remote-address");
  await app.press("id:project-browse");
  await app.waitFor("id:open-dir-code");
  await app.press("id:open-dir-code");
  await app.press("id:select-folder");
  expect(app.texts()).toContain("/m/code");
});

test("project Browse uses the native dialog only for the bound machine in a shared workspace",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:enroll");
  await app.press("id:browse-beta");
  await app.press("id:shared");
  await app.press("id:project-browse");
  expect(app.layout("id:picker-path")).toBeNull();
  await app.press("id:restart-engine");
  await app.press("id:complete");
  await app.waitUntil(()=>app.texts().includes("settled"));
  expect(app.layout("id:unstage-0")).toBeNull();
  await app.press("id:project-browse");
  await app.press("id:complete");
  await app.waitFor("text:C:/Picked");
  await app.press("id:project-machine");
  await app.press("id:project-machine-b");
  await app.press("id:project-browse");
  await app.waitFor("id:open-dir-code");
  expect(app.texts()).toContain("Browse Beta");
});

test("project Browse uses the Files manager, filters without stale selection and only accepts directories",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.press("id:files-editor");
  await app.press("id:project-browse");
  await app.waitFor("id:entry-code");
  expect(app.value("id:picker-path")).toBe("/m");
  expect(app.texts()).toContain("8 KB");
  await app.press("id:entry-notes.txt");
  expect(app.enabled("id:select-folder")).toBe(false);
  await app.type("id:files-search","CODE");
  expect(app.layout("id:entry-notes.txt")).toBeNull();
  expect(app.enabled("id:select-folder")).toBe(false);
  await app.press("id:files-grid");
  await app.press("id:entry-code");
  await app.press("id:select-folder");
  expect(app.texts()).toContain("/m/code");
});

test("Files manager retries root discovery and never confirms a directory in file mode",async()=>{
  const app=await open("./ManagedPicker.fixture.tsx",{platform:"windows",width:970,height:800});
  await app.press("text:Retry");
  await app.press("text:Code");
  await app.waitFor("id:entry-src");
  expect(app.enabled("id:files-parent")).toBe(false);
  await app.press("id:entry-src");
  expect(app.enabled("id:select-file")).toBe(false);
  await app.press("id:entry-main.rs");
  await app.press("id:select-file");
  expect(app.texts()).toContain("/code/main.rs");
});

test("Files manager restores selection after reverting or abandoning an address edit",async()=>{
  const app=await open("./ManagedPicker.fixture.tsx",{platform:"windows",width:970,height:800});
  await app.press("text:Retry");
  await app.press("id:entry-main.rs");
  await app.type("id:picker-path","x");
  expect(app.enabled("id:select-file")).toBe(false);
  await app.keyboard.press("backspace");
  expect(app.enabled("id:select-file")).toBe(true);
  await app.type("id:picker-path","x");
  await app.press("id:entry-src");
  expect(app.value("id:picker-path")).toBe("/home/test");
  expect(app.enabled("id:select-file")).toBe(false);
  await app.press("id:entry-main.rs");
  await app.press("id:select-file");
  expect(app.texts()).toContain("/home/test/main.rs");
});

test("Files manager retries a failed address but refreshes the last working directory",async()=>{
  const app=await open("./ManagedPicker.fixture.tsx",{platform:"windows",width:970,height:800});
  await app.press("text:Retry");
  await app.press("id:entry-src");
  await app.keyboard.press("enter");
  await app.type("id:picker-path"," ");
  await app.keyboard.press("mod+a");
  await app.type("id:picker-path","/missing");
  await app.keyboard.press("enter");
  await app.waitFor("text:Folder unavailable");
  expect(app.value("id:picker-path")).toBe("/home/test/src");
  expect(app.enabled("id:files-parent")).toBe(true);
  await app.press("text:Retry");
  await app.waitFor("text:Folder unavailable");
  await app.press("id:files-refresh");
  await app.waitFor("id:entry-main.rs");
  await app.press("id:entry-main.rs");
  await app.press("id:select-file");
  expect(app.texts()).toContain("/home/test/src/main.rs");
});

test("Files manager cancels a typed folder lookup across a relay account change",async()=>{
  const app=await open("./ManagedPicker.fixture.tsx",{platform:"windows",width:970,height:800});
  await app.press("text:Retry");
  await app.waitFor("id:picker-path");
  await app.type("id:picker-path"," ");
  await app.keyboard.press("mod+a");
  await app.type("id:picker-path","/other");
  await app.keyboard.press("enter");
  await app.waitFor("text:Cancelled");
});

test("project Browse reports an unavailable native picker without clearing the typed path",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.type("id:project-path","C:/My folder");
  await app.press("id:fail-next");
  await app.press("id:project-browse");
  await app.press("id:complete");
  await app.waitUntil(()=>app.texts().includes("settled"));
  expect(app.texts()).toContain("Could not open the file picker");
  await app.keyboard.press("escape");
  expect(app.value("id:project-path")).toBe("C:/My folder");
  expect(app.layout("id:unstage-0")).toBeNull();
});

test("choosing a different folder replaces the typed candidate before registration",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.press("id:project-browse");
  await app.type("id:project-path","C:/Unwanted");
  await app.press("id:complete");
  await app.waitUntil(()=>app.texts().includes("settled"));
  expect(app.value("id:project-path")).toBe("C:/Unwanted");
  expect(app.layout("id:unstage-0")).toBeNull();
  await app.press("id:project-browse");
  await app.press("id:complete");
  await app.waitUntil(()=>app.texts().includes("C:/Picked"));
  expect(app.value("id:project-path")).toBe("");
  await app.press("id:projects-submit");
  await app.waitFor("id:edit-Picked");
  expect(app.texts()).toContain("Submitted: Picked");
});

test("project creation localizes a failed staged path without interpreting it as template text",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:1020});
  await app.press("id:zh-project");
  await app.press("id:shared");
  expect(app.texts()).toContain("新建项目");
  await app.type("id:new-project-name","MyApp");
  await app.type("id:project-path","/src/$&");
  await app.press("id:stage-folder");
  await app.press("id:project-machine");
  await app.press("id:project-machine-b");
  await app.press("id:disconnect-alpha");
  await app.type("id:project-path","/other");
  expect(app.texts()).toContain("创建（含 2 个文件夹）");
  await app.press("id:projects-submit");
  await app.waitUntil(()=>app.texts().includes("无法添加 /src/$&：Alpha 已不再连接。请另选一台机器。"));
  expect(app.texts()).toContain("create:MyApp");
});

test("Enter in the shared project name creates the project, preserving its capitalization",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:shared");
  await app.type("id:new-project-name","Blue sky");
  await app.keyboard.press("enter");
  await app.waitUntil(()=>app.texts().includes("create:Blue sky"));
});

test("detected folders can browse another directory without losing the filter or closing after add",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:remote-address");
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.press("id:folder-0");
  await app.press("id:projects-submit");
  await app.waitFor("id:edit-Alpha");
  await app.press("id:edit-Alpha");
  await app.press("id:project-nav-Folders");
  await app.press("id:choose-detected");
  await app.type("id:detected-filter","Beta");
  await app.press("id:project-browse");
  await app.waitFor("id:open-dir-code");
  await app.keyboard.press("escape");
  await app.waitUntil(()=>!app.layout("id:picker-path"));
  expect(app.value("id:detected-filter")).toBe("Beta");
  await app.press("id:project-browse");
  await app.waitFor("id:open-dir-code");
  await app.press("id:open-dir-code");
  await app.press("id:select-folder");
  await app.waitFor("text:Added /m/code to Alpha.");
  expect(app.value("id:detected-filter")).toBe("Beta");
  await app.press("id:detected-done");
  expect(app.texts()).toContain("/m/code");
});

async function batchPicker(queue=false) {
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:manage");
  if (queue) await app.press("id:batch-moves");
  await app.press("id:detected-batch");
  await app.press("id:edit-Target");
  await app.press("id:project-nav-Folders");
  await app.type("id:project-path","C:/Draft");
  await app.press("id:choose-detected");
  return app;
}

test("Escape from the detected filter returns to Folders and then the project opener",async()=>{
  const app=await batchPicker();
  await app.press("id:add-to-project-C:/Beta");
  await app.waitFor("text:Added C:/Beta to Target.");
  await app.type("id:detected-filter","Beta");
  await app.keyboard.press("escape");
  await app.waitFor("id:project-path");
  expect(app.value("id:project-path")).toBe("C:/Draft");
  await app.keyboard.press("escape");
  await app.waitUntil(()=>!app.layout("id:project-settings"));
  await app.keyboard.press("enter");
  await app.waitFor("id:project-nav-Folders");
  expect(app.texts()).toContain("Edit Target");
});

test("detected batch allows other adds and Done while one folder is pending",async()=>{
  const app=await batchPicker();
  await app.press("id:add-to-project-C:/Delayed");
  expect(app.enabled("id:add-to-project-C:/Delayed")).toBe(false);
  expect(app.enabled("id:add-to-project-C:/Beta")).toBe(true);
  expect(app.enabled("id:project-browse")).toBe(true);
  await app.press("id:add-to-project-C:/Beta");
  await app.waitFor("text:Added C:/Beta to Target.");
  await app.press("id:detected-done");
  expect(app.value("id:project-path")).toBe("C:/Draft");
  await app.press("id:project-close");
  await app.press("id:complete");
  await app.waitFor("text:Submitted: Beta,Delayed");
});

test("detected batch names failed paths and Escape declines only the current move",async()=>{
  const app=await batchPicker();
  await app.press("id:add-to-project-C:/Rejected");
  await app.waitFor("text:Could not add C:/Rejected: Access denied");
  await app.press("id:add-to-project-C:/Docs");
  await app.waitFor("id:decline-move");
  await app.keyboard.press("escape");
  await app.waitUntil(()=>!app.layout("id:decline-move"));
  expect(app.enabled("id:add-to-project-C:/Docs")).toBe(true);
  await app.press("id:add-to-project-C:/Docs");
  await app.press("id:accept-move");
  await app.waitFor("text:Added C:/Docs to Target.");
  await app.press("id:detected-done");
  await app.press("id:project-close");
  expect(app.texts()).toContain("Submitted: Docs");
});

test("detected batch dismiss returns to the folder draft and cannot retarget a late add",async()=>{
  const app=await batchPicker();
  await app.press("id:add-to-project-C:/Delayed");
  await app.keyboard.press("escape");
  await app.waitFor("id:project-path");
  expect(app.value("id:project-path")).toBe("C:/Draft");
  await app.press("id:project-close");
  await app.press("id:replace-host");
  await app.press("id:complete");
  await app.wait(50);
  expect(app.texts().some(text=>text.startsWith("Submitted:"))).toBe(false);
});

test("detected batch rechecks the remaining standalone folder after the first confirmed move",async()=>{
  const app=await batchPicker(true);
  await app.press("id:add-to-project-C:/Docs");
  await app.press("id:add-to-project-C:/Source");
  await app.waitFor("id:accept-move");
  await app.wait(80);
  await app.press("id:accept-move");
  await app.waitFor("text:Added C:/Source to Target.");
  await app.press("id:detected-done");
  await app.press("id:project-close");
  expect(app.texts()).toContain("Submitted: Docs,Source");
});

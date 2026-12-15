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

test("project Browse uses the daemon folder tree when the Files editor is enabled on loopback",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:manage");
  await app.press("id:projects-create");
  await app.press("id:files-editor");
  await app.press("id:project-browse");
  await app.waitFor("id:open-dir-code");
  expect(app.value("id:picker-path")).toBe("/m");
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

test("Enter in the shared project name creates the project, preserving its capitalization",async()=>{
  const app=await open("./Projects.fixture.tsx",{platform:"windows",width:1100,height:980});
  await app.press("id:shared");
  await app.type("id:new-project-name","Blue sky");
  await app.keyboard.press("enter");
  await app.waitUntil(()=>app.texts().includes("create:Blue sky"));
});

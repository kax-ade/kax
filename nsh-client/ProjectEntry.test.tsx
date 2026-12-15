import { expect, open, test } from "nsh/test";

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

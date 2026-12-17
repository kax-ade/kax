import { expect, open, test } from "nsh/test";

const launch=()=>open("./ProjectRemoval.fixture.tsx",{platform:"windows",width:1000,height:820});
const gone="Blue sky is no longer a project here — it was removed, or the workspace changed.";

test("removing the root preserves the promoted folder's own project name",async()=>{
  const app=await launch();
  await app.press("id:named");
  await app.hover("id:project-rail-title");
  await app.waitFor("text:/code");
  await app.press("id:project-nav-Folders");
  await app.press("id:remove-folder-one");
  await app.press("id:confirm-project-change");
  await app.waitUntil(()=>app.texts().includes("Removed: one"));
  await app.press("id:project-nav-General");
  await app.hover("id:project-rail-title");
  await app.waitFor("text:/docs");
  expect(app.accessibility("id:project-nav-General")?.selected).toBe(true);
  expect(app.texts()).toContain("Edit My Library");
  expect(app.value("id:project-name")).toBe("My Library");
  expect(app.texts()).toContain("Names: 1");
});

test("local delete removes children first, forgets the custom name and explains the disappearance",async()=>{
  const app=await launch();
  await app.press("id:delete");
  await app.press("id:project-delete");
  await app.press("id:confirm-project-change");
  await app.waitUntil(()=>app.texts().includes("Removed: two,one"));
  expect(app.texts()).toContain("Names: 0");
  expect(app.texts()).toContain(gone);
});

for (const mode of ["race","during"]) test("local delete stops when folder membership changes: "+mode,async()=>{
  const app=await launch();
  await app.press("id:"+mode);
  await app.press("id:project-delete");
  await app.press("id:confirm-project-change");
  await app.waitUntil(()=>app.texts().includes("Selection changed"));
  expect(app.texts()).toContain("Names: 1");
  expect(app.texts()).toContain(mode==="race"?"Removed: none":"Removed: two");
});

for(const action of ["promote","move"]) test("project settings follow only a promoted root: "+action,async()=>{
  const app=await launch();
  await app.press("id:"+action);
  await app.press("id:project-delete");
  await app.keyboard.press("f6");
  await app.waitUntil(()=>!app.texts().includes("Edit Blue sky") || !app.layout("id:project-name"));
  if (action==="move") expect(app.texts()).toContain(gone);
  else expect(app.value("id:project-name")).toBe("Docs");
  expect(app.layout("id:confirm-project-change")).toBeNull();
});

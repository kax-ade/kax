import { expect,open,test } from "nsh/test";

test("desktop pet follows its installed package, remembers a drag across hide/show and leaves a small window",async()=>{
  const app=await open("./Pet.fixture.tsx",{platform:"windows",width:900,height:700});
  expect(app.layout("id:pet-stage")).toBeNull();
  await app.press("id:install");
  await app.waitFor("id:pet-stage");
  const stage=()=>app.layout("id:pet-stage")!;
  const before=stage().x;
  await app.drag("id:pet-stage",{x:-90,y:-40});
  expect(stage().x).toBeLessThan(before-60);
  const moved=stage().x;
  await app.hover("id:pet-stage");
  await app.press("id:pet-hide");
  expect(app.layout("id:pet-stage")).toBeNull();
  await app.press("id:pet-show");
  await app.waitFor("id:pet-stage");
  expect(stage().x).toBe(moved);
  await app.press("id:offline");
  expect(stage().x).toBe(moved);
  await app.setViewport(450,300);
  expect(app.layout("id:pet-stage")).toBeNull();
  await app.setViewport(600,540);
  await app.waitFor("id:pet-stage");
  expect(stage().x).toBeLessThan(500);
  await app.press("id:uninstall");
  expect(app.layout("id:pet-stage")).toBeNull();
});

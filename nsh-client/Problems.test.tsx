import { expect, open, test } from "nsh/test";

test("a delayed save cannot overwrite a later setting after recovery",async()=>{
  const app=await open("./Problems.fixture.tsx",{platform:"windows",width:800,height:500});
  await app.press("id:start");
  await app.press("id:change");
  await app.wait(60);
  expect(app.texts()).toContain("Storage full");
  await app.press("id:recover");
  await app.press("id:burst");
  await app.wait(320);
  expect(app.texts()).not.toContain("Storage full");
  expect(app.texts()).toContain("Latest");
});

test("workbench warns before connection and protects unread settings from overwrite",async()=>{
  const app=await open("./Problems.fixture.tsx",{platform:"windows",width:800,height:500});
  await app.press("id:recover");
  await app.press("id:read");
  await app.wait(60);
  expect(app.texts()).toContain("Storage locked");
  await app.press("Dismiss");
  await app.press("id:recover");
  await app.press("id:change");
  await app.wait(60);
  expect(app.texts()).not.toContain("Storage locked");
  expect(app.texts()).toContain("No saved settings");
});

test("workbench replaces failed save warnings, retries and clears after recovery",async()=>{
  const app=await open("./Problems.fixture.tsx",{platform:"windows",width:800,height:500});
  await app.press("id:start");
  await app.press("id:change");
  await app.press("id:change");
  await app.wait(60);
  expect(app.texts().filter(text=>text==="Storage full").length).toBe(1);
  await app.press("Retry");
  await app.wait(60);
  expect(app.texts()).toContain("Storage full");
  await app.press("id:recover");
  await app.press("Retry");
  await app.wait(60);
  expect(app.texts()).toContain("Desk");
  expect(app.texts()).not.toContain("Storage full");
});

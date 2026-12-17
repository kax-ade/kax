import { expect, open, test } from "nsh/test";

test("launch auto-install can be cancelled and a newer release found hourly never restarts",async()=>{
  const app=await open("./Updates.fixture.tsx",{platform:"windows",width:800,height:500});
  await app.press("id:auto");
  await app.press("id:launch");
  await app.wait(60);
  expect(app.texts()).toContain("1 downloads");
  expect(app.texts().join(" ")).toContain("25%");
  await app.press("Cancel");
  await app.wait(60);
  expect(app.texts()).toContain("Download cancelled.");
  await app.press("Later");
  await app.press("id:hour");
  await app.wait(60);
  expect(app.texts()).not.toContain("KAX 2 is ready to install");
  await app.press("id:next");
  await app.wait(60);
  expect(app.texts()).toContain("KAX 3 is ready to install");
  expect(app.texts()).toContain("1 downloads");
  expect(app.texts()).not.toContain("Download cancelled.");
});

test("failure dismissal lasts until success and an offline check keeps a known release",async()=>{
  const app=await open("./Updates.fixture.tsx",{platform:"windows",width:800,height:500});
  await app.press("id:fail");
  await app.wait(60);
  await app.press("Dismiss");
  await app.press("id:fail");
  await app.wait(60);
  expect(app.texts().join(" ")).not.toContain("Offline");
  await app.press("id:next");
  await app.wait(60);
  await app.press("id:fail");
  await app.wait(60);
  expect(app.texts()).toContain("KAX 3 is ready to install");
  await app.press("Download manually");
  await app.wait(60);
  expect(app.texts().join(" ")).toContain("https://example.org/installer");
});

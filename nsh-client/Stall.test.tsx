import { expect, open, test } from "nsh/test";

async function stalled(){
  const app=await open("./Stall.fixture.tsx",{platform:"windows",width:680,height:440,clock:{}});
  await app.wait(100);
  expect(app.texts()).toContain("no progress for 12 min");
  return app;
}

test("a stalled turn waits for its own queue receipt after switching chats",async()=>{
  const app=await stalled();
  await app.press("id:stall-continue");
  expect(app.texts()).toContain("send slow");
  expect(app.enabled("id:stall-continue")).toBe(false);
  await app.press("id:replay");
  await app.press("id:switch");
  await app.press("id:other");
  expect(app.texts()).toContain("send slow");
  await app.press("id:queued");
  expect(app.texts()).toContain("flush slow");
});

test("a directly delivered continuation cannot interrupt its own turn",async()=>{
  const app=await stalled();
  await app.press("id:stall-continue");
  await app.press("id:delivered");
  await app.press("id:queued");
  expect(app.texts()).toContain("send slow");
});

test("a stalled terminal can only be interrupted and a snooze expires on progress",async()=>{
  const app=await stalled();
  await app.press("id:stall-wait");
  expect(app.layout("id:stall-continue")).toBeNull();
  await app.press("id:pty");
  await app.press("id:progress");
  await app.wait(100);
  expect(app.texts()).toContain("Interrupt");
  await app.press("id:stall-continue");
  expect(app.texts()).toContain("interrupt slow");
});

test("a stalled turn can retry after timeout and respects disabled reminders",async()=>{
  const app=await stalled();
  await app.press("id:stall-continue");
  await app.wait(32000);
  expect(app.enabled("id:stall-continue")).toBe(true);
  await app.press("id:queued");
  expect(app.texts()).toContain("send slow");
  await app.press("id:off");
  expect(app.layout("id:stall-continue")).toBeNull();
});

test("a refused continuation unlocks the stalled turn immediately",async()=>{
  const app=await stalled();
  await app.press("id:stall-continue");
  await app.press("id:refuse");
  expect(app.enabled("id:stall-continue")).toBe(true);
  await app.press("id:queued");
  expect(app.texts()).toContain("send slow");
});

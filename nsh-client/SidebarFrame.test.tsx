import {expect,open,test} from "nsh/test";

test("collapsing the sidebar gives its space to the open chat and preserves both views",async()=>{
  const app=await open("./SidebarFrame.fixture.tsx",{width:1060,height:680,platform:"windows"});
  await app.press("id:edit-sidebar");
  await app.press("id:edit-chat");
  const before=app.layout("id:chat")!;
  await app.press("id:toggle");
  expect(app.layout("id:chat")?.x).toBe(0);
  expect(app.texts()).toContain("chat: 1");
  await app.press("id:edit-chat");
  await app.press("id:toggle");
  expect(app.layout("id:chat")?.x).toBe(before.x);
  expect(app.texts()).toContain("chat: 2");
  expect(app.texts()).toContain("sidebar: 1");
});

test("the focused sidebar edge resizes in small and large steps and respects the limits",async()=>{
  const app=await open("./SidebarFrame.fixture.tsx",{width:1060,height:680,platform:"windows"});
  const width=()=>app.layout("id:sidebar")!.width;
  for(let i=0;i<6 && width()===308;i++){
    await app.keyboard.press("tab");
    await app.keyboard.press("right");
    await app.wait(50);
  }
  expect(width()).toBe(324);
  await app.keyboard.press("shift+left");
  expect(width()).toBe(260);
  await app.keyboard.press("end");
  expect(width()).toBe(560);
  await app.keyboard.press("home");
  expect(width()).toBe(240);
  await app.keyboard.press("tab");
  await app.keyboard.press("right");
  expect(width()).toBe(240);
  await app.press("id:sidebar-edge");
  await app.press("id:sidebar-edge");
  expect(width()).toBe(308);
});

test("dragging the sidebar reserves the chat and keeps the preferred size after a squeeze",async()=>{
  const app=await open("./SidebarFrame.fixture.tsx",{width:1060,height:680,platform:"windows"});
  await app.drag("id:sidebar-edge",{x:82});
  expect(app.layout("id:sidebar")?.width).toBe(390);
  expect(app.texts()).toContain("width:390");
  await app.setViewport(650,680);
  expect(app.layout("id:chat")!.width>=360).toBe(true);
  await app.drag("id:sidebar-edge",{x:30});
  expect(app.texts()).toContain("width:390");
  await app.press("id:toggle");
  await app.setViewport(320,680);
  expect(app.layout("id:chat")?.width).toBe(320);
  await app.press("id:toggle");
  await app.setViewport(1060,680);
  expect(app.layout("id:sidebar")?.width).toBe(390);
});

import { expect, open, test } from "nsh/test";
import { speakerFor } from "./src/components/transcript/Speaker";
import type { KaxStore } from "./src/store";

const launch=()=>open("./Speakers.fixture.tsx",{platform:"windows",width:960,height:1300});

test("local installs, tracked sessions and ownerless mirrors follow the Tauri viewer rules",()=>{
  const chat={origin:"relay",machineId:"host",tracked:false};
  const machine={machineId:"host",ownerName:"Alex",ownerUserId:""};
  let localId="other";
  const store={
    activeSession:()=>chat,remoteMachines:()=>[machine],viewerId:()=>"me",daemonInfo:()=>({machineId:localId}),
  } as unknown as KaxStore;
  const resolve=(authorId="",title="")=>speakerFor(store,{authorId,title,id:"u",seq:1,ts:"",kind:"user",text:"Hi"});
  expect(resolve().label).toBe("Unknown user");
  machine.ownerUserId="me";
  expect(resolve().label).toBe("You");
  expect(resolve("","Taylor").mine).toBe(false);
  chat.tracked=true;
  expect(resolve().mine).toBe(false);
  expect(resolve().label).toBe("Alex");
  expect(resolve("gui-123abc").mine).toBe(false);
  localId="HOST";
  expect(resolve("gui-123abc").mine).toBe(true);
  chat.tracked=false;
  machine.ownerUserId="another";
  expect(resolve().mine).toBe(true);
  chat.origin="local";
  expect(resolve("previous-install","Old device").label).toBe("You");
});

test("a remote mirror never claims the reader by default and follows a late owner without overriding named turns",async()=>{
  const app=await launch();
  await app.waitUntil(()=>app.texts().includes("I can help"));
  expect(app.texts()).toContain("Unknown user");
  expect(app.texts()).toContain("You");
  expect(app.texts()).not.toContain("Taylor");
  await app.press("id:owner");
  expect(app.texts()).toContain("Robin");
  expect(app.texts()).not.toContain("Unknown user");
  expect(app.texts()).toContain("Dana");
  await app.press("id:speaker-u-3");
  expect(app.texts()).toContain("peer");
});

test("automation discloses the origin and plugin ID even for unrecognized future automation",async()=>{
  const app=await launch();
  await app.press("id:automation");
  await app.waitUntil(()=>app.texts().includes("Follow up"));
  expect(app.texts()).toContain("Composed automatically by a loop");
  expect(app.texts()).toContain("Composed automatically to continue a goal");
  expect(app.texts()).toContain("Reported by the plugin Build report");
  expect(app.texts()).toContain("dev.report");
  expect(app.texts()).toContain("Composed automatically");
});

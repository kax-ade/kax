import { expect, open, test } from "nsh/test";
import { speakerFor } from "./src/components/transcript/Speaker";
import type { KaxStore } from "./src/store";

const launch=()=>open("./Speakers.fixture.tsx",{platform:"windows",width:960,height:1300});

test("a prompt gains and loses its disclosure as the same text wraps at different widths",async()=>{
  const app=await launch();
  await app.press("id:wrap");
  await app.waitFor("id:prompt-body-u-4");
  expect(app.layout("id:prompt-toggle-u-4")).toBeNull();
  await app.setViewport(320,1300);
  await app.waitFor("id:prompt-toggle-u-4");
  await app.press("id:prompt-toggle-u-4");
  await app.setViewport(960,1300);
  await app.waitUntil(()=>!app.layout("id:prompt-toggle-u-4"));
});

test("a long prompt expands in place and collapses back to the measured preview",async()=>{
  const app=await launch();
  await app.press("id:long");
  await app.waitFor("id:prompt-toggle-u-4");
  expect(app.layout("id:prompt-toggle-u-1")).toBeNull();
  const h=()=>app.layout("id:prompt-body-u-4")!.height;
  const folded=h();
  expect(folded).toBeGreaterThan(300);
  await app.press("id:prompt-toggle-u-4");
  expect(app.texts()).toContain("Show less");
  expect(h()).toBeGreaterThan(folded+80);
  await app.press("id:prompt-toggle-u-4");
  expect(h()).toBe(folded);
});

test("a command result starts folded and opens as plain output, never as a runnable code block",async()=>{
  const app=await launch();
  await app.press("id:result");
  await app.waitUntil(()=>app.texts().includes("Command result sent to agent"));
  expect(app.texts().join(" ")).not.toContain("Command output");
  await app.press("id:command-result-u-4");
  expect(app.texts().join(" ")).toContain("Command output");
  expect(app.layout("id:copy-fence-0")).toBeNull();
  await app.press("id:long");
  await app.waitFor("id:prompt-toggle-u-5");
  expect(app.texts().join(" ")).toContain("Command output");
  await app.press("id:command-result-u-4");
  expect(app.texts().join(" ")).not.toContain("Command output");
});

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
  expect(app.layout("id:viewer-access")).toBeNull();
  await app.keyboard.press("escape");
  await app.press("id:speaker-u-2");
  expect(app.texts()).toContain("This is you.");
  expect(app.texts()).toContain("Taylor");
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

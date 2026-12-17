import {expect,open,test} from "nsh/test";
import {buildTranscriptDisplay,emptyTranscriptState,reduceSessionEvent} from "./src/transcript";

test("response headers keep the model and effort used for each turn and report its measured duration and outcome",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1200,height:1300});
  await app.press("id:response-history");
  await app.wait(100);
  const labels=app.texts().join(" ");
  expect(labels).toContain("Codex · old-model · high · 処理時間 8 秒");
  expect(labels).toContain("失敗");
  expect(labels).toContain("Claude · new-model · 処理時間 3 秒");
  expect(labels).toContain("キャンセル済み");
});

test("paged history reports failures and measured time before loading the tool details",async()=>{
  const app=await open("./RoundHistory.fixture.tsx",{platform:"windows",width:900,height:650});
  await app.waitFor("id:history-toggle-old");
  expect(app.texts().join(" ")).toContain("cooked for 7s");
  expect(app.texts().join(" ")).toContain("failed");
  expect(app.layout("id:history-retry-old")).toBeNull();
});

test("only settled tool-only replies infer cancellation, never an unprobed live reply",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1100,height:1000});
  await app.press("id:empty-tool");
  expect(app.texts().join(" ")).not.toContain("cancelled");
  await app.press("id:round");
  expect(app.texts().join(" ")).toContain("cancelled");
  await app.press("id:settle");
  await app.press("id:round-header-u-4");
  await app.press("id:error");
  expect(app.texts()).toContain("git log");
});

test("reply headers wait for lifecycle evidence before inferring cancellation without a roster",()=>{
  let state=emptyTranscriptState();
  const send=(kind:string,data:Record<string,unknown>)=>{
    state=reduceSessionEvent(state,{type:"session.event",sessionId:"a",seq:state.lastSeq+1,event:{kind,data}});
  };
  const row=()=>buildTranscriptDisplay(state,new WeakSet()).items.findLast(item=>item.kind==="response");
  send("user_message",{text:"Review"});
  send("tool_call",{id:"1",name:"Bash",input:{command:"git status"}});
  expect(row()?.outcome).toBeUndefined();
  send("state_update",{state:"running"});
  expect(row()?.outcome).toBeUndefined();
  send("state_update",{state:"idle"});
  expect(row()?.outcome).toBe("cancelled");
});

test("history marks failed turns, allowing a recovered step to keep its own error",()=>{
  let state=emptyTranscriptState();
  const send=(kind:string,data:Record<string,unknown>)=>{
    state=reduceSessionEvent(state,{type:"session.event",sessionId:"a",seq:state.lastSeq+1,event:{kind,data}});
  };
  send("user_message",{text:"Check the build"});
  send("tool_call",{id:"test",name:"Bash",input:{command:"pnpm test"}});
  send("tool_result",{id:"test",isError:true,output:"Failed"});
  send("error",{message:"Transient failure"});
  send("assistant_text",{text:"The retry passed."});
  send("status",{phase:"turn/completed",detail:{turn:{status:"completed"}}});
  send("user_message",{text:"Review"});
  send("assistant_text",{text:"Partial answer"});
  send("status",{phase:"turn/completed",detail:{turn:{status:"failed"}}});
  const display=buildTranscriptDisplay(state,new WeakSet());
  expect(display.rounds.map(round=>round.hasError)).toEqual([false,true]);
  expect(display.items.some(row=>row.kind==="entry" && row.entry.kind==="error")).toBe(true);
});

test("opening a pinned reply reveals the work immediately below the header in a long answer",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:900,height:720});
  await app.press("id:round");
  await app.press("id:fragment");
  await app.scroll("id:transcript-list",600);
  const id="id:pinned-round-header-u-2";
  await app.press(id);
  await app.wait(100);
  const tool=app.layout("id:tool-row-tc-3")!;
  const list=app.layout("id:transcript-list")!;
  const header=app.layout(id)!;
  expect(tool.y>=header.y+header.height).toBe(true);
  expect(tool.y+tool.height).toBeLessThan(list.y+list.height);
});

test("slow history can be retried before timeout and ignores a late reply from the old request",async()=>{
  const app=await open("./RoundHistory.fixture.tsx",{platform:"windows",width:900,height:750,clock:{}});
  await app.wait(50);
  await app.press("id:hold-read");
  expect(app.texts()).toContain("Loading this conversation...");
  await app.wait(1300);
  expect(app.layout("id:history-retry-opening")).toBeNull();
  await app.wait(250);
  await app.press("id:history-retry-opening");
  await app.press("id:late-read");
  await app.wait(100);
  expect(app.layout("id:history-toggle-old")).toBeNull();
  expect(app.texts()).toContain("Loading this conversation...");
  await app.press("id:finish-read");
  await app.wait(1600);
  expect(app.layout("id:history-toggle-old")).not.toBeNull();
  await app.press("id:empty-read");
  await app.wait(1600);
  expect(app.texts()).toContain("No messages yet");
  expect(app.layout("id:history-retry-opening")).toBeNull();
});

test("history retries a transient disconnect and leaves unsupported legacy engines on live replay",async()=>{
  const app=await open("./RoundHistory.fixture.tsx",{platform:"windows",width:900,height:750,clock:{}});
  await app.wait(50);
  await app.press("id:connection-reset");
  await app.wait(100);
  expect(app.layout("id:history-toggle-old")).toBeNull();
  await app.wait(1100);
  expect(app.layout("id:history-toggle-old")).not.toBeNull();
  await app.press("id:legacy");
  await app.wait(3500);
  expect(app.layout("id:history-toggle-old")).toBeNull();
  expect(app.layout("id:history-retry-opening")).toBeNull();
});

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

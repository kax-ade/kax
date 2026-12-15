import { mount, View } from "nsh";
import { createKaxStore } from "./src/store";
import { SessionColumn } from "./src/components/SessionColumn";
import type { KaxClient } from "kax-native";

mount(()=>{
  let emit!:(raw:string)=>void;
  let reads=0;
  const ts="2026-10-23T08:12:00Z";
  const frame=(seq:number,kind:string,data:object)=>({seq,ts,event:{kind,data}});
  const prompt=frame(12,"user_message",{text:"Check the working tree"});
  const answer=frame(44,"assistant_text",{text:"The working tree is clean."});
  const row={id:"old",head:prompt,prompt,tail:answer,response:answer,startedAt:ts,endedAt:ts,
    toolCalls:1,complete:true,truncated:false};
  const store=createKaxStore({
    onEvent(fn:typeof emit){emit=fn;},
    attachSession(){},
    readRounds(machineId:string,sessionId:string,roundId?:string,cursor?:string){
      const requestId="history-"+(++reads);
      const first=cursor==="forward:";
      const reply={type:"session.rounds.result",requestId,machineId,sessionId,roundId,count:1,
        rounds:roundId?[]:[row],hasMore:first,cursor:first?"forward:2":undefined,
        error:roundId && reads===2?"History unavailable":undefined,
        events:!roundId?[]:first?[prompt,frame(20,"tool_call",{id:"git",name:"Bash",input:{command:"git status"}})]:
          [frame(21,"tool_result",{toolCallId:"git",output:"nothing to commit"}),answer]};
      setTimeout(()=>emit(JSON.stringify(reply)),10);
      return requestId;
    },
  } as unknown as KaxClient);
  store.daemonInfo.set({machineId:"local"});
  store.connectionState.set("connected");
  store.localProjects.set([{projectId:"p",machineId:"local",name:"Example",path:"/repo"}]);
  store.selectedSessionId.set("fixture");
  emit(JSON.stringify({type:"session.list.result",sessions:[
    {sessionId:"fixture",machineId:"local",vendor:"codex",cwd:"/repo",state:"alive",lastSeq:0}]}));
  return <View class="flex-1 bg-background"><SessionColumn store={store}/></View>;
});

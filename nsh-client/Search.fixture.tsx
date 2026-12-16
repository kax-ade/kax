import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { WorkspaceDialogHost } from "./src/components/pages/WorkspacePageHost";

mount(()=>{
  const events=signal<string[]>([]);
  let emit:(s:string)=>void;
  const store=createKaxStore({onEvent:()=>{}} as unknown as KaxClient,{
    onEvent:(fn:typeof emit)=>{emit=fn;},
    searchHistory:(json:string)=>{
      const cmd=JSON.parse(json);
      const {machineId,requestId}=cmd;
      if (cmd.type==="request.cancel") {
        events.update(prev=>[...prev,"cancel "+machineId]);
        throw Error("transport already disconnected");
      }
      events.update(prev=>[...prev,"search "+machineId]);
      if (cmd.terms[0]==="pending" || (machineId==="b" && cmd.has?.includes("code"))) return;
      if (cmd.terms[0]==="failed") {
        emit(JSON.stringify({type:"session.search.result",machineId,sourceMachineId:machineId,requestId,
          hits:[],error:"unavailable",truncated:true,scannedBytes:0,scannedSessions:0}));
        return;
      }
      if (cmd.terms[0]==="absent") {
        emit(JSON.stringify({type:"session.search.result",machineId,sourceMachineId:machineId,requestId,
          hits:[],truncated:false,scannedBytes:100,scannedSessions:1}));
        return;
      }
      if (cmd.sessionIds.join(",")!==machineId+"-chat" || cmd.authors[0]!=="user" ||
          cmd.terms.join("|")!=="blue sky" || !cmd.excludeAutomated) throw Error("unexpected query");
      const reply=(sourceMachineId:string,excerpt:string)=>emit(JSON.stringify({
        type:"session.search.result",machineId,sourceMachineId,requestId,truncated:machineId==="a",scannedBytes:100,scannedSessions:machineId==="a"?2:3,
        hits:[machineId+"-chat","unlisted"].map(sessionId=>({sessionId,machineId,score:1,author:"user",
          sessionName:"Shared title",ranges:[{start:0,len:8}],has:["code"],
          excerpt:sessionId==="unlisted"?"unlisted text":excerpt,ts:"2026-12-01T10:00:00Z",vendor:"codex"})),
      }));
      reply("wrong","wrong source");
      reply(machineId,"unopened "+machineId);
    },
  } as unknown as RelayFleetClient);
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  store.relayState.set("connected");
  store.remoteMachines.set(["a","b","c"].map(machineId=>({machineId,name:machineId,online:machineId!=="c",capabilities:[]})));
  const fixture={...store,listed:()=>["a","b","c"].map(machineId=>({
    machineId,sessionId:machineId+"-chat",origin:"relay" as const,cwd:"/app",lastSeq:0,vendor:"codex",
  }))};
  store.openWorkspacePage("search");
  return <Window id="history" defaultSize={{width:1100,height:820}}>
    <View class="flex-1 bg-background">
      <Text>{events().join(",")}</Text>
      <Text>{"Selected "+(store.selectedSessionId()??"none")}</Text>
      <WorkspaceDialogHost store={fixture}/>
    </View>
  </Window>;
});

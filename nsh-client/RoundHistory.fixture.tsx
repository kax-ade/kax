import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { SessionColumn } from "./src/components/SessionColumn";
import type { KaxClient } from "kax-native";

mount(()=>{
  let emit!:(raw:string)=>void;
  let reads=0;
  let hold=false;
  let command={id:"git",name:"Bash",input:{command:"git status"}} as {id:string;name:string;input:unknown};
  let output="nothing to commit";
  const script="text(await tools.exec_command({cmd:'git branch'})); text(await tools.exec_command({cmd:'git tag'}))";
  const results=JSON.stringify([
    {i:1,status:"fulfilled",value:{output:"v1.2",exit_code:0,chunk_id:"b",wall_time_seconds:0.2}},
    {i:0,status:"fulfilled",value:{output:"* feature",exit_code:0,chunk_id:"a",wall_time_seconds:0.1}},
  ]);
  let stale:(()=>void)|undefined;
  let release: (()=>void)|undefined;
  let failOnce=true;
  let refusal:string|undefined;
  let empty=false;
  const ts="2026-10-23T08:12:00Z";
  const frame=(seq:number,kind:string,data:object)=>({seq,ts,event:{kind,data}});
  const prompt=frame(12,"user_message",{text:"Check the working tree",fullText:"Use git. Check the working tree"});
  const answer=frame(44,"assistant_text",{text:"The working tree is clean.\n\n~~~sh\ngit status\n~~~"});
  const row={id:"old",head:prompt,prompt,tail:answer,response:answer,startedAt:ts,endedAt:ts,
    toolCalls:1,complete:true,truncated:false,durationMs:7000,outcome:"failed"};
  const store=createKaxStore({
    onEvent(fn:typeof emit){emit=fn;},
    attachSession(){},
    readRounds(machineId:string,sessionId:string,roundId?:string,cursor?:string){
      const requestId="history-"+(++reads);
      const first=cursor==="forward:";
      const reply={type:"session.rounds.result",requestId,machineId,sessionId,roundId,count:1,
        rounds:roundId || empty?[]:[row],hasMore:first,cursor:first?"forward:2":undefined,
        error:roundId && failOnce?"History unavailable":refusal,
        events:!roundId?[]:first?[prompt,frame(20,"tool_call",command)]:
          [frame(21,"tool_result",{toolCallId:command.id,output}),answer]};
      if(roundId)failOnce=false;
      refusal=undefined;
      const deliver=()=>emit(JSON.stringify(reply));
      if (hold) {stale=release; release=deliver;}
      else setTimeout(deliver,10);
      return requestId;
    },
  } as unknown as KaxClient);
  store.daemonInfo.set({machineId:"local"});
  store.connectionState.set("connected");
  store.localProjects.set([{projectId:"p",machineId:"local",name:"Example",path:"/repo"}]);
  store.selectedSessionId.set("fixture");
  emit(JSON.stringify({type:"session.list.result",sessions:[
    {sessionId:"fixture",machineId:"local",vendor:"codex",cwd:"/repo",state:"alive",lastSeq:0}]}));
  return <View class="flex-1 bg-background">
    <Button testID="connection-reset" onPress={()=>{refusal="connection reset";store.roundHistory.reload();}}><Text>Disconnect</Text></Button>
    <Button testID="empty-read" onPress={()=>{hold=false;empty=true;store.roundHistory.reload();}}><Text>Empty</Text></Button>
    <Button testID="legacy" onPress={()=>{refusal="unsupported command";store.roundHistory.reload();}}><Text>Legacy</Text></Button>
    <Button testID="hold-read" onPress={()=>{hold=true;store.roundHistory.reload();}}><Text>Hold</Text></Button>
    <Button testID="late-read" onPress={()=>stale?.()}><Text>Late</Text></Button>
    <Button testID="finish-read" onPress={()=>{hold=false;release?.();}}><Text>Finish</Text></Button>
    <View class="flex-row">
      <Button testID="batch" onPress={()=>{command={id:"git",name:"functions.exec",input:script};output=results;failOnce=false;}}><Text>Batch</Text></Button>
      <Button testID="edit-record" onPress={()=>{
        command={id:"edit",name:"Edit",input:{file_path:"/repo/header.ts",old_string:"old",new_string:"new"}};
        output="Edited with warnings";
        failOnce=false;
      }}><Text>Edit</Text></Button>
    </View>
    <Button testID="detail" onPress={()=>store.settings.update(s=>({...s,logLevel:s.logLevel==="debug"?"info":"debug"}))}><Text>Detail</Text></Button>
    <Button testID="long-history" onPress={()=>{
      answer.event.data={text:Array.from({length:80},(_,i)=>"Paragraph "+i).join("\n\n")};
      store.roundHistory.reload();
    }}><Text>Long history</Text></Button>
    <SessionColumn store={store}/>
  </View>;
});

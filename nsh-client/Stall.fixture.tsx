import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { RunningPlan } from "./src/components/transcript/RunningPlan";

mount(()=>{
  let receive!:(raw:string)=>void;
  const emit=(event:unknown)=>receive(JSON.stringify(event));
  const log=signal("");
  let prompt="",seq=0;
  const store=createKaxStore({
    onEvent(fn:typeof receive){receive=fn;},
    interruptSession(id:string){log.set("interrupt "+id);},
    sendInput(id:string,text:string,_user:unknown,steer:boolean){
      prompt=text;
      log.set((steer?"steer ":"send ")+id);
      return "message";
    },
    queueAction(id:string,action:string){log.set(action+" "+id);},
  } as unknown as KaxClient);
  const now=()=>new Date(Date.now()-12*60000).toISOString();
  const event=(kind:string,data:unknown)=>emit({type:"session.event",sessionId:"slow",seq:++seq,ts:now(),event:{kind,data}});
  const roster=(mode="sdk")=>emit({type:"session.list.result",sessions:["slow","other"].map(sessionId=>({
    sessionId,machineId:"local",vendor:"codex",cwd:"/repo",state:"alive",status:"running",mode,lastSeq:0}))});
  store.connectionState.set("connected");
  roster();
  store.selectedSessionId.set("slow");
  store.draftMode.set(false);
  emit({type:"session.commands",sessionId:"slow",commands:[],canSteer:true});
  const queued=(sessionId:string)=>emit({type:"queue.state",sessionId,entries:[
    {id:"one",userId:"local-nsh",name:"Me",text:prompt,at:new Date().toISOString()}]});
  event("state_update",{state:"running"});
  event("tool_call",{id:"cmd",name:"Bash",input:{command:"sleep 1"}});
  return <View class="flex-1 p-5 bg-background">
    <RunningPlan store={store}/>
    <Text>{log()}</Text>
    <Button testID="pty" onPress={()=>roster("pty")}><Text>Terminal</Text></Button>
    <Button testID="off" onPress={()=>store.updateSettings({stallMinutes:0})}><Text>Off</Text></Button>
    <Button testID="progress" onPress={()=>event("assistant_text",{text:"Hello"})}><Text>Progress</Text></Button>
    <Button testID="switch" onPress={()=>store.selectedSessionId.set("other")}><Text>Switch</Text></Button>
    <Button testID="other" onPress={()=>queued("other")}><Text>Other</Text></Button>
    <Button testID="queued" onPress={()=>queued("slow")}><Text>Queued</Text></Button>
    <Button testID="replay" onPress={()=>emit({type:"session.event",sessionId:"slow",seq:1,ts:now(),event:{kind:"user_message",data:{text:prompt}}})}><Text>Replay</Text></Button>
    <Button testID="refuse" onPress={()=>emit({type:"session.event",sessionId:"slow",seq:++seq,requestId:"message",ts:now(),event:{kind:"error",data:{message:"refused"}}})}><Text>Refuse</Text></Button>
    <Button testID="delivered" onPress={()=>event("user_message",{text:prompt})}><Text>Delivered</Text></Button>
  </View>;
});

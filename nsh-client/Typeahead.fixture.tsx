import { mount, View, Text } from "nsh";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { ComposerCard } from "./src/components/transcript/ComposerCard";
import { createKaxStore } from "./src/store";

mount(()=>{
  let emit!:(msg:string)=>void;
  const store=createKaxStore({onEvent(fn:typeof emit){emit=fn;}} as unknown as KaxClient,
    {onEvent(){}} as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  emit(JSON.stringify({type:"project.list.result",projects:[{machineId:"local",projectId:"app",path:"/app",name:"App"}]}));
  emit(JSON.stringify({type:"session.list.result",sessions:[
    {sessionId:"second",machineId:"local",state:"alive",tracked:true,vendor:"codex",lastSeq:0,cwd:"/app"},
    {sessionId:"fixture",machineId:"local",state:"alive",tracked:true,vendor:"codex",lastSeq:0,cwd:"/app"}
  ]}));
  store.selectedSessionId.set("fixture");
  emit(JSON.stringify({type:"session.commands",sessionId:"fixture",commands:Array.from({length:12},
    (_,i)=>({name:"task"+i,source:"vendor",description:"Check workspace "+i}))}));
  emit(JSON.stringify({type:"presence",sessionId:"fixture",viewers:[{userId:"ali",name:"Ali",role:"collaborator"},{userId:"long",name:"Ali Chen",role:"collaborator"},...Array.from({length:10},
    (_,i)=>({userId:"user"+i,name:"Sam "+i,role:"collaborator"}))]}));
  let finish:()=>void;
  return <View class="flex-1 bg-background pt-6">
    <View class="overflow-hidden"><ComposerCard store={store}/></View>
    <View testID="read" onPress={()=>{void store.readComposerAttachments(async()=>{
      await new Promise<void>(resolve=>{finish=resolve;});
      return {files:[{id:"report",name:"report.txt",bytes:1,payload:"QQ=="}],error:null};
    });}}><Text>Start read</Text></View>
    <View testID="finish" onPress={()=>finish()}><Text>Finish read</Text></View>
    <View testID="switch-chat" onPress={()=>store.selectedSessionId.set(store.selectedSessionId()==="fixture"?"second":"fixture")}><Text>Switch chat</Text></View>
  </View>;
});

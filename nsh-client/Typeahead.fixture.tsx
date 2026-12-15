import { mount, View } from "nsh";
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
    {sessionId:"fixture",machineId:"local",state:"alive",tracked:true,vendor:"codex",lastSeq:0,cwd:"/app"}
  ]}));
  store.selectedSessionId.set("fixture");
  emit(JSON.stringify({type:"session.commands",sessionId:"fixture",commands:Array.from({length:12},
    (_,i)=>({name:"task"+i,source:"vendor",description:"Check workspace "+i}))}));
  emit(JSON.stringify({type:"presence",sessionId:"fixture",viewers:Array.from({length:10},
    (_,i)=>({userId:"user"+i,name:"Sam "+i,role:"collaborator"}))}));
  return <View class="flex-1 bg-background pt-6">
    <View class="overflow-hidden"><ComposerCard store={store}/></View>
  </View>;
});

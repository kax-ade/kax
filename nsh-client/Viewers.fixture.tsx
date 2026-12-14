import { mount, View } from "nsh";
import type { KaxClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { PresenceAvatars } from "./src/components/ViewerCard";

mount(()=>{
  let emit!: (raw:string)=>void;
  const store = createKaxStore({onEvent(fn:typeof emit){emit=fn;}} as unknown as KaxClient);
  store.connectionState.set("connected");
  store.selectedSessionId.set("fixture");
  const sessionId="fixture";
  emit(JSON.stringify({type:"session.list.result",sessions:[
    {sessionId,machineId:"local",vendor:"codex",cwd:"/repo",state:"alive",lastSeq:0}]}));
  emit(JSON.stringify({type:"presence",sessionId,viewers:[
    {userId:"local-nsh",name:"Alex",role:"owner"},
    {userId:"sam",name:"Sam Taylor",role:"collaborator",verified:true},
    {userId:"lee",name:"Lee",role:"observer"},
    {userId:"pat",name:"Pat Gomez",role:"observer"},
  ]}));
  emit(JSON.stringify({type:"mention.state",sessionId,pending:{sam:2}}));
  return <View class="flex-1 items-end p-4 bg-background"><PresenceAvatars store={store}/></View>;
});

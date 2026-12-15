import { mount, View } from "nsh";
import { Window } from "nsh/desktop";
import type { KaxClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { Sidebar } from "./src/components/Sidebar";
import { SessionColumn } from "./src/components/SessionColumn";

mount(()=>{
  let emit!:(raw:string)=>void;
  const store=createKaxStore({
    onEvent(fn:typeof emit) {emit=fn;},
    spawnSession() {
      setTimeout(()=>emit(JSON.stringify({type:"session.event",requestId:"start",sessionId:"refused",
        event:{kind:"error",data:{message:"Claude is unavailable in this project."}}})),5);
      return "start";
    },
  } as unknown as KaxClient);
  store.connectionState.set("connected");
  emit(JSON.stringify({type:"project.list.result",projects:[{projectId:"demo",machineId:"local",name:"Example",path:"/repo"}]}));
  store.openNewChatDraft("/repo","local");
  store.spawnVendor.set("claude");
  store.draftText.set("Update the notes");
  return <Window id="draft" defaultSize={{width:1120,height:820}}><View class="flex-1 flex-row bg-background">
    <View class="w-[280px]"><Sidebar store={store}/></View>
    <SessionColumn store={store}/>
  </View></Window>;
});

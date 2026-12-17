import { keymap, mount, View, Text } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { WorkspaceRail } from "./src/components/WorkspaceRail";

mount(()=>{
  let emit!:(raw:string)=>void;
  let refuse=false;
  const store=createKaxStore({onEvent(fn:typeof emit){emit=fn;},attachSession(){if(refuse){refuse=false;throw Error("Unable to attach");}}} as unknown as KaxClient);
  const sessionId="notify";
  const machineId="local";
  store.connectionState.set("connected");
  emit(JSON.stringify({type:"project.list.result",projects:[{projectId:"p",name:"Test",machineId,path:"/repo"}]}));
  emit(JSON.stringify({type:"session.list.result",sessions:[{sessionId,machineId,cwd:"/repo",projectId:"p",name:"Release",state:"alive",lastSeq:3},
    {sessionId:"previous",machineId,cwd:"/repo",projectId:"p",name:"Previous chat",state:"alive",lastSeq:0}]}));
  let seq=0;
  const event=(kind:string,data:object)=>emit(JSON.stringify({type:"session.event",sessionId,
    seq:++seq,ts:new Date().toISOString(),event:{kind,data}}));
  event("agent_question",{requestId:"ask",questions:[{prompt:"Ship today?"}]});
  event("permission_request",{requestId:"run",tool:"Read"});
  event("plan",{entries:[{content:"Prepare notes",status:"pending"}]});
  keymap.bind("f6",()=>store.updateSettings({locale:"zh-CN"}));
  return <View class="flex-1 flex-row bg-background">
    <WorkspaceRail store={store}/>
    <View class="flex-1 items-end p-4 gap-3">
      {store.settingsOpen()?<Text>Settings opened</Text>:null}
      <Text>{"Selected: "+(store.selectedSessionId()??"none")}</Text>
      <Button testID="fail-attach" onPress={()=>{store.selectSession("previous");refuse=true;}}><Text>Fail once</Text></Button>
      <Button testID="resolve" onPress={()=>{
        event("permission_withdrawn",{requestId:"run"});
        event("question_answered",{requestId:"ask"});
        event("plan",{entries:[]});
        event("state_update",{state:"idle",stopReason:"end_turn"});
      }}><Text class="text-foreground">Resolve</Text></Button>
      <Button testID="many" onPress={()=>{
        for(let n=0;n<101;n++) event("permission_request",{requestId:"p"+n,tool:"Tool "+n});
      }}><Text class="text-foreground">More requests</Text></Button>
    </View>
  </View>;
});

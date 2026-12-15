import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { setupDesktopIntegration } from "./src/desktop";
import { SettingsModal } from "./src/components/SettingsModal";

mount(()=>{
  let emit!:(raw:string)=>void;
  const store=createKaxStore({onEvent(fn:typeof emit){emit=fn;}} as unknown as KaxClient);
  setupDesktopIntegration(store);
  const machineId="local";
  emit(JSON.stringify({type:"project.list.result",projects:[{projectId:"p",name:"Release",machineId,path:"/repo"}]}));
  emit(JSON.stringify({type:"session.list.result",sessions:["alpha","beta"].map(sessionId=>({
    sessionId,name:sessionId,projectId:"p",machineId,vendor:"codex",state:"alive",lastSeq:2,cwd:"/repo"}))}));
  return <View class="flex-1 bg-background p-4 gap-3">
    {["alpha","beta"].map(id=><Button testID={id} onPress={()=>store.selectSession(id)}>
      <Text class="text-foreground">{id}</Text>
    </Button>)}
    <Text class="text-foreground">{"Active: "+(store.activeWorkspacePage()??store.selectedSessionId())}</Text>
    <Button testID="edit" onPress={()=>store.openSettings("keybindings")}><Text class="text-foreground">Edit</Text></Button>
    <SettingsModal store={store}/>
  </View>;
});

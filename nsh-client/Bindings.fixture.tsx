import { terminalFocus } from "./src/keybindings";
import { mount, signal, Text, View } from "nsh";
import { Button, Input, Terminal } from "nsh/base";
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
  const typed=signal("");
  return <View class="flex-1 bg-background p-4 gap-3">
    {["alpha","beta"].map(id=><Button testID={id} onPress={()=>store.selectSession(id)}>
      <Text class="text-foreground">{id}</Text>
    </Button>)}
    <Text class="text-foreground">{"Active: "+(store.activeWorkspacePage()??store.selectedSessionId())}</Text>
    <Input testID="field" class="h-9 text-foreground"/>
    <Text class="text-foreground">{"Sidebar: "+(store.sidebarHidden()?"hidden":"shown")}</Text>
    <View {...terminalFocus(store)} class="flex-1"><Terminal class="flex-1" testID="shell" onData={e=>typed.update(value=>value+e.data)}/></View>
    <Text class="text-foreground">{"Terminal: "+JSON.stringify(typed())}</Text>
    <Button testID="edit" onPress={()=>store.openSettings("keybindings")}><Text class="text-foreground">Edit</Text></Button>
    <SettingsModal store={store}/>
  </View>;
});

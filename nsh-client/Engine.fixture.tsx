import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { engineControl } from "./src/engine";
import { Sidebar } from "./src/components/Sidebar";

mount(()=>{
  const store=createKaxStore();
  store.connectionState.set("connected");
  let version="1";
  const engine=engineControl(async action=>{
    if (action==="restart") version="2";
    return JSON.stringify({appVersion:"2",state:"running",receipt:"snapshot",
      info:{kaxVersion:version,nonce:"boot",activeSessions:3}});
  },async()=>{});
  void engine.poll();
  return <View class="flex-1 flex-row bg-background">
    <View class="w-[286px]"><Sidebar store={{...store,engine}}/></View>
    <Button testID="stopped" onPress={()=>engine.status.set({state:"stopped",canStart:true,url:"",appBuild:null,appVersion:"2"})}>
      <Text>Stopped</Text>
    </Button>
  </View>;
});

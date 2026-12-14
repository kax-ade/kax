import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { engineControl } from "./src/engine";
import { Sidebar } from "./src/components/Sidebar";
import { EnginePanel } from "./src/components/EnginePanel";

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
  const client={...store,engine,connect:async()=>{store.connectionState.set("connected");}};
  const base={appBuild:null,appVersion:"2",url:"ws://127.0.0.1:8012"};
  return <View class="flex-1 flex-row bg-background">
    <View class="w-[286px]"><Sidebar store={client}/></View>
    <View class="gap-3">
    <Button testID="starting" onPress={()=>{
      store.attemptedUrl.set(base.url);
      store.connectionState.set("error");
      engine.status.set({...base,state:"starting"});
    }}><Text>Starting</Text></Button>
    <Button testID="stopped" onPress={()=>engine.status.set({state:"stopped",canStart:true,url:"",appBuild:null,appVersion:"2"})}>
      <Text>Stopped</Text>
    </Button>
    <Button testID="conflict" onPress={()=>engine.status.set({...base,state:"failed",error:{kind:"port-in-use",message:"Port already in use"}})}>
      <Text>Conflict</Text>
    </Button>
    <Button testID="remote" onPress={()=>store.machineFilter.set("other")}><Text>Remote</Text></Button>
    <Button testID="local" onPress={()=>store.machineFilter.set("local")}><Text>Local</Text></Button>
    </View>
    <View class="relative flex-1">
      {store.engineBlocked()?<EnginePanel store={client}/>:store.attemptedUrl()?<Text>Reconnected</Text>:null}
    </View>
  </View>;
});

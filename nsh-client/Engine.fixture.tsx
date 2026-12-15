import { mount, signal, Text, View } from "nsh";
import { DaemonControls } from "./src/components/DaemonControls";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { engineControl } from "./src/engine";
import { Sidebar } from "./src/components/Sidebar";
import { EnginePanel } from "./src/components/EnginePanel";

mount(()=>{
  const store=createKaxStore();
  store.connectionState.set("connected");
  let version="1";
  let mirror=true;
  const controls=signal(false);
  const engine=engineControl(async action=>{
    if (action==="logs") return JSON.stringify(["Daemon is ready"]);
    if (action==="mirror-on" || action==="mirror-off") {
      mirror=action==="mirror-on";
      return JSON.stringify({enabled:mirror});
    }
    if(action==="stop") return JSON.stringify({state:"stopped",canStart:true,mirrorEnabled:mirror});
    if (action==="restart") version="2";
    return JSON.stringify({appVersion:"2",state:"running",receipt:"snapshot"+version,canStop:version==="2",mirrorEnabled:mirror,
      url:"ws://127.0.0.1:8012",info:{kaxVersion:version,nonce:"boot"+version,activeSessions:3,protocolVersion:"0.1.2",
        startedBy:"cli",pid:9876,port:8012,stateDir:"C:/kax",logFile:"C:/kax/logs/daemon.log"}});
  },async()=>{});
  void engine.poll();
  const client={...store,engine,connect:async()=>{store.connectionState.set("connected");}};
  const base={appBuild:null,appVersion:"2",url:"ws://127.0.0.1:8012"};
  return <View class="flex-1 flex-row bg-background">
    <View class="w-[286px]"><Sidebar store={client}/></View>
    <View class="gap-3">
    <Button testID="controls" onPress={()=>controls.set(true)}><Text>Controls</Text></Button>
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
      {controls()?<View class="p-5"><DaemonControls store={client}/></View>:null}
      {store.engineBlocked()?<EnginePanel store={client}/>:store.attemptedUrl()?<Text>Reconnected</Text>:null}
    </View>
  </View>;
});

import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { LocalHomePage } from "./src/components/pages/LocalHomePage";
import { PluginStorePage } from "./src/components/pages/PluginStorePage";

mount(()=>{
  let remote!:(raw:string)=>void;
  let emit!:(raw:string)=>void;
  let seq=0;
  const saved=signal("");
  const paths=["C:/Godot/4.5.exe","C:/Godot/4.6.exe"];
  let values={provider:"retired",godotPath:""};
  let secret=true;
  const store=createKaxStore({
    onEvent(callback:typeof emit){emit=callback;},
    refresh(){},
    pluginAction(machineId:string,raw:string){
      const {pluginId,action,values:next,secrets}=JSON.parse(raw);
      const requestId="cfg-"+(++seq);
      if(action==="writeConfig"){
        if(next.provider==="retired")throw Error("Option no longer offered");
        values={...values,...next};
        if(secrets?.token===null) secret=false;
        saved.set([machineId,values.godotPath,values.provider,secrets===undefined?"keep":secret?"replace":"clear"].join(":"));
      }
      const data={type:"machine.plugins.config.result",requestId,machineId,pluginId,values,
        secretsSet:secret?["token"]:[],detected:{godotPath:paths}};
      setTimeout(()=>{
        emit(JSON.stringify({...data,pluginId:"other.tool",detected:{}}));
        emit(JSON.stringify(data));
      },20);
      return requestId;
    },
  } as unknown as KaxClient,{
    onEvent(callback:typeof remote){remote=callback;},
    pluginAction(machineId:string,raw:string){
      const {pluginId,action}=JSON.parse(raw);
      const requestId="relay-"+(++seq);
      const data={type:"machine.plugins.config.result",requestId,machineId,pluginId,values:{},secretsSet:[]};
      if(action==="writeConfig")saved.set("remote write");
      setTimeout(()=>{
        remote(JSON.stringify({...data,sourceMachineId:"other",values:{provider:"wrong-machine"}}));
        remote(JSON.stringify({...data,sourceMachineId:machineId,detected:{godotPath:["/bin/godot"]}}));
      },20);
      return requestId;
    },
  } as unknown as RelayFleetClient);
  store.catalog.fetch=async()=>JSON.stringify({entries:[]});
  store.daemonInfo.set({machineId:"desk",kaxVersion:"0.2.25"});
  store.connectionState.set("connected");
  store.settings.set({...store.settings(),installedPlugins:["demo.play"]});
  store.machinePlugins.set({desk:[{enabled:true,manifest:{id:"demo.play",name:"Play",version:"1.0.0",
    settings:[{key:"godotPath",label:"Godot executable",kind:"text"},
      {key:"provider",label:"Provider",kind:"select",options:[{label:"Local",value:"local"}]},
      {key:"token",label:"Access token",kind:"secret"}]}}]});
  function worker(){
    store.settings.update(s=>({...s,remoteFeaturesExperiment:true}));
    store.relayState.set("connected");
    store.remoteMachines.set([{machineId:"worker",name:"Worker",online:true,capabilities:[]}]);
    store.shared.permissions.set({worker:"write"});
    store.shared.manageable.set(new Set(["worker"]));
    store.machinePlugins.update(rows=>({...rows,worker:rows.desk!}));
    store.openPluginStore("worker");
  }
  return <View class="flex-1 bg-background">
    <View class="flex-row gap-3">
      <Button testID="worker" onPress={worker}><Text>Worker</Text></Button>
      <Button testID="revoke" onPress={()=>store.shared.manageable.set(new Set())}><Text>Revoke</Text></Button>
    </View>
    <Text>{saved()}</Text>
    <Button testID="back-home" onPress={()=>store.pluginStoreMachine.set("")}><Text>Home</Text></Button>
    {store.pluginStoreMachine()?<PluginStorePage store={store}/>:<LocalHomePage store={store}/>}
  </View>;
});

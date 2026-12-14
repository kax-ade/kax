import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { MachineSettingsDialog } from "./src/components/MachineSettingsDialog";
import { LocalHomePage } from "./src/components/pages/LocalHomePage";
import { createKaxStore } from "./src/store";

mount(()=>{
  let emit!:(raw:string)=>void;
  let good=true;
  let count=0;
  function answer(response:object) {
    const requestId="request-"+(++count);
    setTimeout(()=>emit(JSON.stringify({...response,requestId})),10);
    return requestId;
  }
  const store=createKaxStore({
    onEvent:(f:typeof emit)=>{emit=f;},
    machineNode:(machineId:string,action:string)=>{
      if (action!=="read") throw Error("unexpected mutation");
      const system={path:"/bin/node",source:"system",version:"22.0"};
      return answer({type:"machine.node.result",machineId,version:"v1",installing:false,resolution:{
        node:system,system,systemError:null,managed:null,minimumMajor:20,managedVersion:"24",
        configured:good?null:{path:"/bad",error:"Invalid executable",version:null}}});
    },
    readProviders:()=>answer({type:"machine.providers.result",providers:[],models:[]}),
  } as unknown as KaxClient,{onEvent:()=>{}} as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  let installed=false;
  let failRemoval=false;
  let probes=0;
  store.sandbox=async action=>{
    if (action==="logs") {
      if (failRemoval) throw Error("Log unavailable");
      return "Setup diagnostic";
    }
    if (action==="status") {
      if (++probes===1) throw Error("Status failed");
      return JSON.stringify({enabled:true,runtime:"helper",ready:installed,reason:installed?null:"Not provisioned"});
    }
    await new Promise<void>(resolve=>setTimeout(resolve,500));
    if (action==="uninstall" && failRemoval) throw Error("Could not remove");
    installed=action==="setup";
    return installed?"Enabled":"Removed";
  };
  store.daemonInfo.set({machineId:"home",capabilities:["gemini"],kaxVersion:"0.2.25"});
  store.importableFolders.set([{path:"/repo",name:"Repo",sessionCount:3,lastActiveAt:""},
    {path:"/tmp",name:"Temp",sessionCount:1,lastActiveAt:"",caution:"temp"}]);
  return <View class="flex-1">
    <Button testID="fail-removal" onPress={()=>{failRemoval=true;}}><Text>Refuse removal</Text></Button>
    <Button testID="daemon" onPress={()=>store.openMachineSettings("local","daemon","local")}><Text>Daemon</Text></Button>
    <Button testID="broken" onPress={()=>{good=false;}}><Text>Break node</Text></Button>
    <Button testID="break-later" onPress={()=>setTimeout(()=>{good=false;},600)}><Text>Break later</Text></Button>
    <LocalHomePage store={store}/>
    <MachineSettingsDialog store={store}/>
  </View>;
});

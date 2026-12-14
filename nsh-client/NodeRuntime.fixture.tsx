import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { MachineSettingsDialog } from "./src/components/MachineSettingsDialog";
import { createKaxStore } from "./src/store";

mount(() => {
  const log=signal("");
  let count=0;
  let installed=false;
  let configured:string|null=null;
  let conflict=true;
  function mock(remote:boolean) {
    let emit!:(raw:string)=>void;
    return {
      onEvent:(callback:typeof emit)=>{emit=callback;},
      machineNode:(machineId:string, action:string, path:string|null, version:string|null)=>{
        const n=++count;
        const requestId="node-"+n;
        log.set([machineId,action,path??"-",version??"-"].join(":"));
        const send=(result:object)=>emit(JSON.stringify({machineId,requestId,...remote?{sourceMachineId:machineId}:{},...result}));
        const refuse=(message:string)=>send({type:"session.event",sessionId:"vcs",event:{kind:"error",data:{message}}});
        setTimeout(()=>{
          if (!remote && n===1) return refuse("Probe failed");
          if (action==="write" && conflict && !remote) {
            conflict=false;
            return refuse("Concurrent change");
          }
          if (action==="install") installed=true;
          if (action==="write") configured=path;
          const system={path:"/bin/node",version:"22.1",source:"system"};
          const managed=installed?{path:"/kax/node",version:"24.0",source:"managed"}:null;
          const chosen=configured?{path:configured,version:"24.0",source:"configured"}:null;
          const result={type:"machine.node.result",version:"v"+n,installing:false,resolution:{
            configured:chosen?{...chosen,error:null}:null,node:chosen??system,
            system,systemError:null,managed,managedVersion:"24.0",minimumMajor:20}};
          send({...result,machineId:"wrong",version:"incorrect"});
          if (remote) send({...result,sourceMachineId:"wrong",version:"incorrect"});
          send(result);
          if (action==="install") send({...result,requestId:undefined});
        },20);
        return requestId;
      },
      machineAccess:async()=>JSON.stringify([{machineId:"owner",permission:"write",manage:true}]),
      browseRoots:async()=>JSON.stringify({home:"/bin",roots:[{name:"bin",path:"/bin"}]}),
      listDir:async()=>JSON.stringify({path:"/bin",entries:[{name:"node24",path:"/bin/node24",isDir:false}]}),
    };
  }
  const store=createKaxStore(mock(false) as unknown as KaxClient,mock(true) as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  store.daemonInfo.set({machineId:"home"});
  store.relayUrl.set("https://example.invalid");
  store.relayAccountId.set("me");
  store.relayState.set("connected");
  store.remoteMachines.set(["owner","guest"].map(machineId=>({machineId,name:machineId,online:true,capabilities:[]})));
  return <View class="flex-1">
    <Button testID="local" onPress={()=>store.openMachineSettings("local","daemon","local")}><Text>Local</Text></Button>
    {["owner","guest"].map(id=><Button testID={id} onPress={()=>{
      void store.shared.loadAccess();
      store.openMachineSettings(id,"general","relay");
    }}><Text>{id}</Text></Button>)}
    <Button testID="switch-later" onPress={()=>setTimeout(()=>store.relayAccountId.set("another"),1200)}><Text>Change account</Text></Button>
    <Button testID="refresh-later" onPress={()=>setTimeout(()=>store.remoteMachines.update(rows=>rows.map(m=>({...m}))),400)}><Text>Refresh roster</Text></Button>
    <Text>{log()}</Text>
    <MachineSettingsDialog store={store}/>
  </View>;
});

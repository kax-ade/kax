import { mount, signal, View, Text } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { ProviderModels } from "./src/components/ProviderModels";

mount(()=>{
  let seq=0;
  const calls=signal("No writes");
  const mode=signal("ok");
  function machine(origin:string) {
    let receive:(s:string)=>void;
    let version="v1";
    let selected="obsolete";
    let rows=[{id:"private",name:"Private model"}];
    let count=0;
    function answer(machineId:string,requestId:string,profiles:boolean) {
      receive(JSON.stringify({type:profiles?"machine.providers.result":"machine.models.result",requestId,
        sourceMachineId:machineId,providers:[],models:[
          {vendor:"claude",id:"sonnet",source:"vendor",origin:"cli",label:"Sonnet",resolvedModel:"claude-sonnet-4-5"},
          ...rows.map(m=>({vendor:"claude",id:m.id,label:m.name??m.id,source:"custom"}))],
        modelDefaults:selected?[{vendor:"claude",modelId:selected}]:[],
        modelVersions:[{vendor:"claude",version}],harvest:[{vendor:"claude",outcome:"ok"}]}));
    }
    return {
      onEvent(handler:typeof receive){receive=handler;},
      readProviders(id:string){
        const requestId="read"+(++seq);
        setTimeout(()=>answer(id,requestId,true),10);
        return requestId;
      },
      providerControl(){return "unused";},
      providerModels(machineId:string,vendor:string,raw:string|null){
        const requestId="models"+(++seq);
        if (!raw) {
          calls.set(origin+" refresh "+vendor);
          setTimeout(()=>answer(machineId,requestId,false),10);
          return requestId;
        }
        const data=JSON.parse(raw);
        calls.set([origin,machineId,vendor,data.expectedVersion,data.defaultModel??"keep",
          data.models.map((m:{id:string;name?:string})=>m.id+"="+(m.name??"")).join(",")].join("|"));
        if (mode()==="conflict") {
          rows.push({id:"peer",name:"Peer addition"});
          version="changed";
          mode.set("ok");
          setTimeout(()=>receive(JSON.stringify({type:"session.event",sessionId:"vcs",requestId,sourceMachineId:machineId,
            event:{kind:"error",data:{message:"Settings changed elsewhere"}}})),10);
        } else {
          rows=data.models;
          version="write"+(++count);
          selected=data.defaultModel??selected;
          setTimeout(()=>answer(machineId,requestId,false),20);
        }
        return requestId;
      },
    };
  }
  const store=createKaxStore(machine("local") as unknown as KaxClient,machine("relay") as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  store.daemonInfo.set({machineId:"desk"});
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  store.relayState.set("connected");
  store.relayAccountId.set("server");
  store.relayUrl.set("https://example.invalid");
  store.remoteMachines.set([{machineId:"worker",online:true,capabilities:[],name:"Worker",ownerUserId:"other"}]);
  store.shared.permissions.set({worker:"write"});
  store.openMachineSettings("desk","providers","local");
  return <View class="flex-1 bg-background p-3">
    <View class="flex-row gap-3">
      <Button testID="worker" onPress={()=>store.openMachineSettings("worker","providers","relay")}><Text>Worker</Text></Button>
      <Button testID="viewer" onPress={()=>store.shared.permissions.set({worker:"read"})}><Text>Viewer</Text></Button>
      <Button testID="conflict" onPress={()=>mode.set("conflict")}><Text>Conflict</Text></Button>
      <Text class="text-foreground">{calls()}</Text>
    </View>
    <ProviderModels store={store}/>
  </View>;
});

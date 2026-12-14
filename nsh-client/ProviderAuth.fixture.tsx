import { mount, signal, View, Text } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { ProviderModels } from "./src/components/ProviderModels";
import type { ProviderProfile, ProviderProfileInput } from "../packages/protocol/src/binding";

mount(()=>{
  let seq=0;
  const calls=signal("No changes");
  let conflict=false;
  function machine(origin:string) {
    let receive:(s:string)=>void;
    let version="v1", mode="cli", activeProfileId:string|undefined, progressSummaries=false;
    let probe={state:"unprobed",route:"cli",checkedAt:""};
    let profiles:ProviderProfile[]=[
      {id:"empty",name:"Empty",hasToken:false,models:[]},
      {id:"work",name:"Work",baseUrl:"https://example.invalid",hasToken:true,models:["old-id"]}];
    function answer(sourceMachineId:string,requestId:string) {
      receive(JSON.stringify({type:"machine.providers.result",sourceMachineId,requestId,models:[],
        providerVersions:[{vendor:"claude",version}],providers:[{vendor:"claude",profiles,mode,activeProfileId,probe,
          progressSummaries,settingsFile:{paths:["D:/settings.json"],hasToken:false},
          reference:{entries:[{key:"account.email",value:"user@example.invalid"}]}}]}));
    }
    return {
      onEvent(handler:typeof receive){receive=handler;},
      readProviders(id:string){
        const requestId="read"+(++seq);
        setTimeout(()=>answer(id,requestId),10);
        return requestId;
      },
      providerControl(){return "unused";},
      providerAuth(id:string,vendor:string,raw:string){
        const requestId="auth"+(++seq);
        const data=JSON.parse(raw);
        const label=[origin,id,vendor,data.action].join("|");
        calls.set(label);
        if (data.action==="discover") {
          const event={type:"machine.providers.discovered",requestId,vendor,profileId:data.profileId,
            endpoint:"https://example.invalid/v1/models",modelIds:["latest"],reported:3};
          if (conflict) {version="peer";conflict=false;profiles[0]!.name="Changed by peer";}
          setTimeout(()=>receive(JSON.stringify({...event,sourceMachineId:"another",modelIds:["wrong"]})),5);
          setTimeout(()=>receive(JSON.stringify({...event,sourceMachineId:id})),50);
          return requestId;
        }
        if (data.action==="write") {
          if (conflict) {version="peer";conflict=false;}
          if (version!==data.expectedVersion) {
            setTimeout(()=>receive(JSON.stringify({type:"session.event",requestId,sourceMachineId:id,sessionId:"vcs",
              event:{kind:"error",data:{message:"Settings changed elsewhere"}}})),10);
            return requestId;
          }
          const input:ProviderProfileInput[]=data.profiles;
          calls.set([label,version,data.mode,data.activeProfileId??"-",input.map(p=>p.name+":"+p.models.join(",")).join("/"),
            input.filter(p=>p.token!==undefined).length,input.some(p=>"hasToken" in p)].join("|"));
          profiles=input.map(({token,...rest})=>({...rest,hasToken:!!token || !!profiles.find(p=>p.id===rest.id)?.hasToken}));
          mode=data.mode;activeProfileId=data.activeProfileId;version="next";
        } else if (data.action==="probe") probe={state:"pass",route:mode,checkedAt:"today"};
        else if (data.action==="summaries") progressSummaries=data.enabled;
        setTimeout(()=>answer(id,requestId),15);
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
      <Button testID="conflict" onPress={()=>{conflict=true;}}><Text>Conflict</Text></Button>
      <Text class="text-foreground">{calls()}</Text>
    </View>
    <ProviderModels store={store}/>
  </View>;
});

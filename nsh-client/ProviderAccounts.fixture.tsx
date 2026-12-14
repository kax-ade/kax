import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { ProviderModels } from "./src/components/ProviderModels";

mount(()=>{
  const mode=signal("ready"), sent=signal("");
  const choice=signal("No executable writes");
  let seq=0;
  const id="11111111-2222-3333-4444-555555555555";
  function fake(origin:string) {
    let emit:(s:string)=>void;
    let selected:string|undefined;
    let retired=false;
    let name="Team "+origin;
    let updated=false;
    return {
      relayUserId:"owner",
      onEvent(handler:typeof emit){emit=handler;},
      readProviders(){
        const requestId="models"+(++seq);
        if (mode()==="failed") throw Error("Provider read failed");
        setTimeout(()=>emit(JSON.stringify({type:"machine.providers.result",sourceMachineId:"lab",requestId,
          providers:updated?[]:[{vendor:"claude",executable:{method:"auto",state:mode()==="missing"?"missing":"ok",
            ...(mode()==="missing"?{}:{path:"D:/Apps/claude.exe",configuredPath:""}),
            configVersion:"v1",envVar:"KAX_CLAUDE_PATH"}}]
        })),5);
        return requestId;
      },
      providerCli(machineId:string,vendor:string,raw:string|null) {
        const requestId="cli"+(++seq);
        const data={machineId,vendor,requestId,sourceMachineId:machineId};
        const process={pid:55,executable:"D:/Apps/claude.exe",cwd:"D:/Project",startToken:"only-this-process"};
        if (!raw) {
          setTimeout(()=>emit(JSON.stringify({...data,type:"machine.providerCli.planned",
            command:["claude","update"],sessions:1,sessionIds:["untitled-chat"],processes:[process]})),30);
        } else {
          const plan=JSON.parse(raw);
          updated=true;
          sent.set([origin,machineId,plan.processes[0].startToken,plan.sessionIds[0]].join(":"));
          if (mode()!=="fallback") setTimeout(()=>emit(JSON.stringify({...data,type:"machine.providerCli.output",text:"Working"})),15);
          setTimeout(()=>emit(JSON.stringify({...data,type:"machine.providerCli.updated",sessions:1,ended:0,
            survivors:[process],unconfirmed:[{...process,pid:66}],output:"Legacy output"})),150);
        }
        return requestId;
      },
      providerExecutable(machineId:string,vendor:string,method:string,path:string|null,version:string){
        const requestId="write"+(++seq);
        choice.set([origin,machineId,vendor,method,path,version].join(":"));
        setTimeout(()=>emit(JSON.stringify({type:"machine.providers.result",sourceMachineId:machineId,requestId,
          providers:[{vendor,executable:{method,path,configuredPath:path,state:"ready",version:"2.1.400",configVersion:"v2"}}]
        })),5);
        return requestId;
      },
      providerControl(machineId:string,action:string,vendor:string,value:string|null){
        const requestId="p"+(++seq);
        const status=mode();
        sent.set([origin,machineId,action,vendor,value??""].join(":"));
        if(status==="timeout")return requestId;
        const address={requestId,sourceMachineId:machineId,machineId};
        const send=(data:object)=>emit(JSON.stringify({...address,...data}));
        const error={type:"session.event",sessionId:"vcs",event:{kind:"error",
          data:status==="denied"?{denied:"native-account-owner-required"}:{message:"Daemon refused"}}};
        setTimeout(()=>{
          if(status==="denied" || status==="failed")return send(error);
          if(action==="restart")return send({type:"machine.codexDaemon.result"});
          if(action==="select") selected=value??undefined;
          if(action==="retire"){retired=true;selected=undefined;}
          if(action==="create")name=value!;
          const result={type:"machine.providerAccounts.result",revision:"1",
            selected:[{vendor,accountId:selected}],accounts:[
              {vendor,id,name,retired,sealed:false,loginPending:false,
                ...(action==="quota"?{lastQuota:{measuredAt:"2000-01-01T00:00:00Z",available:true,
                  windows:[{id:"week",usedPercent:42},{id:"day"}]}}:{})},
              {vendor:"gemini",id,name:"Other vendor",retired:false,sealed:false,loginPending:false},
            ]};
          if(status==="spoof"){send({...result,sourceMachineId:"wrong"});send({...result,machineId:"wrong"});return;}
          send(result);
        },status==="slow"?800:25);
        return requestId;
      },
    };
  }
  const store=createKaxStore(fake("local") as unknown as KaxClient,fake("relay") as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  store.daemonInfo.set({machineId:"desk"});
  Object.assign(store,{browseExecutable:async()=>{
    if (mode()==="slow") await new Promise<void>(resolve=>setTimeout(resolve,800));
    return "D:/Apps/claude.exe";
  }});
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  store.relayState.set("connected");
  store.relayAccountId.set("account");
  store.relayUrl.set("https://relay.invalid");
  store.remoteMachines.set([{machineId:"lab",name:"Studio",ownerUserId:"owner",online:true,capabilities:[]}]);
  store.shared.permissions.set({lab:"write"});
  store.openMachineSettings("local","providers","local");
  return <View class="flex-1 p-4 bg-background gap-2">
    <View class="flex-row gap-3">
      {["ready","denied","failed","slow","spoof","timeout","missing","fallback"].map(m=>
        <Button testID={m} onPress={()=>mode.set(m)}><Text class="text-foreground">{m}</Text></Button>)}
      <Button testID="remote" onPress={()=>store.openMachineSettings("lab","providers","relay")}><Text class="text-foreground">Remote</Text></Button>
      <Button testID="revoke" onPress={()=>store.remoteMachines.update(ms=>ms.map(m=>({...m,ownerUserId:"other"})))}><Text class="text-foreground">Revoke</Text></Button>
      <Text class="text-foreground">{sent()}</Text>
    </View>
    <Text class="text-foreground">{choice()}</Text>
    <ProviderModels store={store}/>
  </View>;
});

import {mount,signal,Text,View} from "nsh";
import {AutomaticSpending} from "./src/components/AutomaticSpending";
import {createKaxStore} from "./src/store";
import type {KaxClient,RelayFleetClient} from "kax-native";

mount(()=>{
  let emit:(raw:string)=>void,relay:(raw:string)=>void;
  const decision="49f71cbc-4364-450e-9bff-5880d596c68f";
  let index=0, enabled=false;
  const log=signal("No changes");
  const store=createKaxStore({
    onEvent(fn:typeof emit){emit=fn;},
    spendingSettings(machineId:string,action:string,environment:string,value:string) {
      const requestId="request-"+(++index);
      const server=environment || "https://gearzero.ai";
      const token="a".repeat(32);
      if(action==="confirm" && value===token){enabled=true;log.set("Confirmed "+environment);}
      if(action==="disable" && value===decision){enabled=false;log.set("Disabled "+environment);}
      const result=action==="quote"?{accountId:"Alex",server,coins:300,token}:
        {server,decisions:[{id:decision,accountId:"Alex",enabled,retainedEnabled:enabled}]};
      setTimeout(()=>{
        const reply={type:"plugin.result",requestId,context:{machineId},instanceId:"kax-settings-auto-coins",
          pluginId:"kax.gear-zero-assets",contributionId:"kax.gear-zero-assets.editor",result:{ok:true,value:result}};
        relay(JSON.stringify({...reply,result:{ok:false}}));
        emit(JSON.stringify(reply));
        if(action==="quote") store.daemonInfo.set({machineId:machineId});
      },5);
      return requestId;
    },
  } as unknown as KaxClient,{onEvent(fn:typeof relay){relay=fn;}} as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  store.openSettings("account");
  store.daemonInfo.set({machineId:"desktop"});
  store.machinePlugins.set({desktop:[{enabled:true,manifest:{id:"kax.gear-zero-assets",name:"Gear Zero Assets",version:"1"}}]});
  return <View class="flex-1 bg-background p-4">
    <Text class="text-sm text-foreground">{log()}</Text>
    <AutomaticSpending store={store}/>
  </View>;
});

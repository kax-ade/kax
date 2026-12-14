import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { PluginStorePage } from "./src/components/pages/PluginStorePage";

mount(()=>{
  const mode=signal("ok");
  const sent=signal("None");
  const id="demo.paint", version="2.0.0", publishedAt="2026-12-15T00:00:00Z";
  const manifest={id,name:"Paint",version,engines:{kax:"*"},permissions:["network"],contributions:[]};
  function fake(remote:boolean) {
    let receive:(s:string)=>void;
    return {
      onEvent(handler:typeof receive) {receive=handler;},
      pluginAction(machine:string,raw:string) {
        const data=JSON.parse(raw);
        if (mode()==="fail" && data.answering) throw Error("Permission reply refused");
        const requestId="fixture-"+Math.random();
        sent.set([remote?"relay":"local",machine,data.kind??data.answering,data.enabled??""].join(":"));
        setTimeout(()=>receive(JSON.stringify({type:"machine.plugins.result",requestId,machineId:machine,
          sourceMachineId:machine,plugins:[{enabled:data.enabled??false,manifest,question:"q1"}],
          installed:data.kind?{pluginId:id,version,permissionsChanged:true,question:"q1",
            addedPermissions:mode()==="unknown"?undefined:mode()==="removed"?[]:["network"]}:undefined})),30);
        return requestId;
      },
    };
  }
  const store=createKaxStore(fake(false) as unknown as KaxClient,fake(true) as unknown as RelayFleetClient);
  store.daemonInfo.set({machineId:"desk",kaxVersion:"0.2.25"});
  store.connectionState.set("connected");
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  store.relayState.set("connected");
  store.remoteMachines.set([{machineId:"worker",name:"Worker",online:true,capabilities:[]}]);
  store.shared.permissions.set({worker:"write"});
  store.machinePlugins.set({desk:[],worker:[]});
  store.catalog.fetch=async()=>JSON.stringify({entries:[{id,displayName:"Paint",publisher:"demo",
    latest:{version,engines:manifest.engines,publishedAt}}]});
  Object.assign(store.catalog,{readVersion:async()=>{
    const m=mode();
    if (m==="slow") await new Promise<void>(resolve=>setTimeout(resolve,800));
    return JSON.stringify({id,version,manifest:m==="mismatch"?{...manifest,id:"demo.other"}:manifest,
      assets:m==="missing"?[]:[{platform:"any",sizeBytes:12,sha256:"a".repeat(64),url:"/test"}],
      yanked:m==="yanked",publishedAt});
  }});
  Object.assign(store,{pickPluginFile:async()=>"C:/packages/paint.tgz"});
  return <View class="flex-1 bg-background">
    <View class="flex-row gap-3">
      {["ok","mismatch","missing","yanked","slow","removed","unknown","fail"].map(m=>
        <Button testID={m} onPress={()=>mode.set(m)}><Text class="text-foreground">{m}</Text></Button>)}
      <Text class="text-foreground">{sent()}</Text>
    </View>
    <PluginStorePage store={store}/>
  </View>;
});

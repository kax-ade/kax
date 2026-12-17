import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient,RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { MachineSettingsDialog } from "./src/components/MachineSettingsDialog";
import { PluginStorePage } from "./src/components/pages/PluginStorePage";

mount(()=>{
  const store=createKaxStore({onEvent:()=>{}} as unknown as KaxClient,{onEvent:()=>{}} as unknown as RelayFleetClient);
  const hits=signal(0);
  const show=signal(true);
  store.remoteMachines.set([{machineId:"worker",name:"Worker",online:false,capabilities:[]}]);
  store.machinePlugins.set({local:[],worker:[
    {enabled:false,manifest:{id:"kax.test",name:"Worker copy",version:"0.9",contributions:[{kind:"editor"}]}},
    {enabled:true,manifest:{id:"kax.core",name:"Core",version:"1.0"}},
    {enabled:true,manifest:{id:"third.other",name:"Community",version:"1.0"}},
  ]});
  store.updateSettings({registryUrl:"https://registry.invalid",installedPlugins:["kax.core"]});
  store.catalog.fetch=async (url:string)=>{
    hits.update(n=>n+1);
    const first=url==="https://registry.invalid";
    if (first) await new Promise<void>(resolve=>setTimeout(resolve,1600));
    if (url.endsWith("/offline")) throw Error("Offline");
    if (url.endsWith("/malformed")) return "<html/>";
    if (url.endsWith("/empty")) return '{"entries":[]}';
    const item={id:"kax.test",publisher:"kax",displayName:first?"Old source":"Updated source",
      latest:{version:"1.0.0",engines:{kax:"*"},publishedAt:"2026-12-15T00:00:00Z"}};
    return JSON.stringify({entries:[{...item,displayName:"Duplicate"},item]});
  };
  return <View class="flex-1">
    <Text>{"Reads "+hits()}</Text>
    {["offline","malformed","empty"].map(key=><Button testID={key} onPress={()=>store.updateSettings({registryUrl:"https://registry.invalid/"+key})}><Text>{key}</Text></Button>)}
    <Text>{(()=>{const s=store.catalog.snapshot();return s && !s.ok?"Error: "+s.error.kind:"";})()}</Text>
    <Button testID="settings" onPress={()=>store.openMachineSettings("local","daemon","local")}><Text>Settings</Text></Button>
    <Button testID="toggle" onPress={()=>show.set(!show())}><Text>Toggle store</Text></Button>
    {show()?<PluginStorePage store={store}/>:null}
    <MachineSettingsDialog store={store}/>
  </View>;
});

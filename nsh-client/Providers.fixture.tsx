import { computed, mount, signal, View, Text } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { normalizeSettings } from "./src/settings";
import { MachineSettingsDialog } from "./src/components/MachineSettingsDialog";
import { ModelEffortPicker } from "./src/components/transcript/ModelEffortPicker";
import type { MachineModel } from "./src/types";

mount(()=>{
  const store=createKaxStore();
  const models:MachineModel[]=[
    {vendor:"claude",id:"sonnet",label:"Claude Sonnet",origin:"cli",resolvedModel:"claude-sonnet-4-5"},
    {vendor:"claude",id:"sonnet[1m]",label:"Sonnet 1M",origin:"cli",resolvedModel:"claude-sonnet-4-5"},
    {vendor:"claude",id:"claude-sonnet-4-5",label:"claude-sonnet-4-5",origin:"endpoint"},
    {vendor:"claude",id:"gateway/gpt-5",label:"Gateway",origin:"endpoint"},
    {vendor:"claude",id:"custom",label:"Custom",source:"custom"},
    {vendor:"codex",id:"codex",label:"Codex local",origin:"cli"},
  ];
  store.daemonInfo.set({machineId:"laptop"});
  store.spawnVendor.set("claude");
  store.draftModel.set("sonnet[1m]");
  store.catalogs.set(new Map([["local",models],["relay:lab",[...models,
    {vendor:"claude",id:"remote",label:"Remote only",origin:"cli"} as MachineModel]]]));
  const fixture={...store,updateSettings:(patch:Partial<ReturnType<typeof store.settings>>)=>{
    const next=normalizeSettings(JSON.parse(JSON.stringify({...store.settings(),...patch})));
    store.settings.set(next);
    return next;
  }};
  const modelPickerOpen=signal(false);
  const remote={...fixture,modelPickerOpen,
    activeSession:computed<ReturnType<typeof store.activeSession>>(()=>({
      sessionId:"r",machineId:"lab",vendor:"claude",origin:"relay",cwd:"/lab",lastSeq:1,tracked:true,
    })),
    modelPickerDisabled:computed(()=>false),
    openModelPicker:()=>{modelPickerOpen.set(true);return true;},
    providerFork:{...store.providerFork,available:()=>true,canChoose:()=>true,
      models:(v:"claude"|"codex"|"gemini")=>store.modelsFor("relay","lab",v)},
  };
  store.openMachineSettings("lab","providers","relay");
  return <Window id="models" defaultSize={{width:1050,height:780}}>
    <View class="flex-1 bg-background items-center justify-center gap-2">
      <Button testID="local" onPress={()=>store.openMachineSettings("local","providers","local")}><Text>Local settings</Text></Button>
      <Button testID="lab" onPress={()=>store.openMachineSettings("lab","providers","relay")}><Text>Lab settings</Text></Button>
      <ModelEffortPicker store={fixture} draft label="Models" rows={store.modelsFor("local","laptop","claude")}/>
      <ModelEffortPicker store={remote} label="Lab chat" rows={store.modelsFor("relay","lab","claude")}/>
      <Button testID="starting" onPress={()=>{store.daemonInfo.set(null);store.openMachineSettings("local","providers","local");}}>
        <Text>Connecting</Text>
      </Button>
      {store.machineSettingsTarget()?<MachineSettingsDialog store={fixture}/>:null}
    </View>
  </Window>;
});

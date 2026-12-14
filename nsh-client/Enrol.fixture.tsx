import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { Sidebar } from "./src/components/Sidebar";

mount(()=>{
  let calls=0;
  const relay={onEvent:()=>{},onConnectionChange:()=>{},onMachineEvent:()=>{},
    enrolMachine:async()=>{throw Error("Only admins can add machines. Attempt "+(++calls));}};
  const store=createKaxStore(undefined,relay as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  store.relayUrl.set("https://relay.test");
  store.relayAccountId.set("a");
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  store.relayState.set("connected");
  store.shared.workspaces.set(["Studio","Kax"].map(name=>({name,workspaceId:name,role:"member" as const,
    projects:[],trustMode:"trusted" as const,trustUnknown:false,pinnedPrivate:false})));
  store.shared.selected.set("Studio");
  store.engine.status.set({state:"stopped",canStart:false,url:"",appBuild:null,appVersion:"2",configuredBindings:[]});
  return <View class="flex-1 flex-row bg-background">
    <View class="w-[286px]"><Sidebar store={store}/></View>
    <View>
      <Button testID="switch" onPress={()=>store.shared.selected.set("Kax")}><Text>Switch</Text></Button>
      <Button testID="offline" onPress={()=>store.relayState.set("disconnected")}><Text>Offline</Text></Button>
    </View>
  </View>;
});

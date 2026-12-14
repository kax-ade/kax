import { mount, signal, Text, View } from "nsh";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { Sidebar } from "./src/components/Sidebar";
import { WorkspaceDialogHost, WorkspacePageHost } from "./src/components/pages/WorkspacePageHost";

mount(()=>{
  const requests=signal<string[]>([]);
  const north={workspaceId:"studio",name:"North",role:"owner" as const,projects:[]};
  let created="";
  const store=createKaxStore({onEvent:()=>{}} as unknown as KaxClient,{
    onEvent:()=>{},relayUserId:"me",relayUrl:"https://workspace.invalid",
    createOrgWorkspace:async(name:string)=>{
      requests.update(rows=>[...rows,name]);
      if (name==="Taken") throw Error("Name in use");
      created=name;
      return JSON.stringify({...north,workspaceId:"two",name});
    },
    orgTree:async()=>JSON.stringify({workspaces:[north,{...north,workspaceId:"two",name:created}]}),
    workspaceInvite:async()=>"[]",
  } as unknown as RelayFleetClient);
  store.relayUrl.set("https://workspace.invalid");
  store.relayAccountId.set("one");
  store.relayState.set("connected");
  store.shared.workspaces.set([north]);
  store.shared.selected.set("studio");
  return <View class="flex-1 flex-row bg-background">
    <View class="w-[280px]"><Sidebar store={store}/></View>
    <View class="flex-1">
      <Text>{requests().join("|")}</Text>
      {store.activeWorkspacePage()?<WorkspacePageHost store={store}/>:null}
      <WorkspaceDialogHost store={store}/>
    </View>
  </View>;
});

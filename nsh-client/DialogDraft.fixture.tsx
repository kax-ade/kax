import { mount, View } from "nsh";
import { Window } from "nsh/desktop";
import { createKaxStore } from "./src/store";
import { Sidebar } from "./src/components/Sidebar";
import { WorkspaceDialogHost, WorkspacePageHost } from "./src/components/pages/WorkspacePageHost";

mount(()=>{
  const store=createKaxStore();
  store.daemonInfo.set({machineId:"local"});
  store.connectionState.set("connected");
  return <Window id="draft" defaultSize={{width:1120,height:800}}>
    <View class="flex-1 flex-row bg-background">
      <View class="w-[308px]"><Sidebar store={store}/></View>
      <WorkspacePageHost store={store}/>
      <WorkspaceDialogHost store={store}/>
    </View>
  </Window>;
});

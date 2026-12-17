import {cleanup,mount,signal,Text,View} from "nsh";
import {Button} from "nsh/base";
import {SyncNotices} from "./src/components/SyncPane";
import {createKaxStore} from "./src/store";
import {syncId as id} from "./src/sync";
import type {KaxClient,RelayFleetClient} from "kax-native";

mount(()=>{
  let emit!:(data:string)=>void;
  let serial=0,accountId="owner";
  const outcome=signal(""),project="games/pond";
  const store=createKaxStore({
    onEvent(fn:typeof emit){emit=fn;},
    syncAction(machineId:string,workspacePath:string,instanceId:string,method:string,raw:string){
      const requestId=String(++serial);
      const params=JSON.parse(raw);
      if(machineId!=="desk" || workspacePath!=="/repo" || (method!=="status" && params.project!==project))throw Error("Wrong folder");
      const started=method==="task.start";
      const server="https://example.test";
      const value=method==="status"?{server,accountId,connected:true}:{active:started,state:{
        projectId:"project",accountId,server,title:"Pond",action:"download",operation:"job",
        phase:started?"downloading":"ready",localSyncResult:{operationId:"job",action:"download",
        changes:{added:["new.gd"],modified:["main.gd"],deleted:[]}}}};
      setTimeout(()=>emit(JSON.stringify({type:"plugin.result",requestId,pluginId:id,contributionId:id+".editor",
        context:{machineId,workspacePath},instanceId,result:{ok:true,value}})),15);
      return requestId;
    },
  } as unknown as KaxClient,{onEvent(){}} as unknown as RelayFleetClient);
  cleanup(store.sync.watch());
  store.connectionState.set("connected");
  store.daemonInfo.set({machineId:"desk"});
  store.localProjects.set([{projectId:"repo",machineId:"desk",name:"Forest",path:"/repo"}]);
  store.settings.set({...store.settings(),installedPlugins:[id]});
  store.machinePlugins.set({desk:[{enabled:true,manifest:{id,name:"Gear Zero Sync",version:"1",contributions:[
    {kind:"editor",id:id+".editor"},{kind:"service",id:id+".service"},
  ]}}]});
  store.openNewChatDraft("/repo","desk");
  const tab=store.syncTargets()[0];
  async function reopen(){
    if(store.activeReferenceTab()?.kind!=="sync")return;
    const reply=await store.sync.call(tab,"new-frame","status",{});
    const v=reply.value!;
    outcome.set([v.selectedProject,v.selectedFlow,v.resultOperation].join(" · "));
  }
  return <View class="flex-1 bg-background">
    <SyncNotices store={store}/>
    <Text class="text-foreground">{outcome()||"Local workspace"}</Text>
    <Button testID="start" onPress={()=>void store.sync.call(tab,"old-frame","task.start",{project})}><Text>Start</Text></Button>
    <Button testID="reopen" onPress={()=>void reopen()}><Text>Check result</Text></Button>
    <Button testID="disable" onPress={()=>store.machinePlugins.set({})}><Text>Disable</Text></Button>
    <Button testID="account" onPress={()=>{accountId="other";}}><Text>Switch account</Text></Button>
    <Button testID="unregister" onPress={()=>store.localProjects.set([])}><Text>Remove folder</Text></Button>
  </View>;
});

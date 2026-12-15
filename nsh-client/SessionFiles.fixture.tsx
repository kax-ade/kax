import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { SessionColumn } from "./src/components/SessionColumn";
import { ReferenceColumn } from "./src/components/ReferenceColumn";

mount(()=>{
  const read=signal("");
  const id="kax.remote-file-manager";
  const events:Record<string,(raw:string)=>void>={};
  let hold=false;
  let finish=()=>{};
  const fake=(host:string)=>({
    onEvent(fn:(raw:string)=>void){events[host]=fn;},
    listDir:async(machine:string,path:string)=>{
      if (path.endsWith("/private")) throw Error("Access denied");
      if (hold) {
        hold=false;
        await new Promise<void>(resolve=>{finish=resolve;});
        return JSON.stringify({path,entries:[{name:"stale",path:path+"/stale",isDir:true}]});
      }
      const nested=path.endsWith("/src");
      const root=host==="local"?"/repo":"C:/Repo";
      return JSON.stringify({path,parent:nested?root.toLowerCase():root+"-other",entries:[
        {name:"outside",isDir:true,path:root+"-other"},
        ...nested?[]:[{name:"src",isDir:true,path:root+"/src"}],
        {name:"private",isDir:true,path:path+"/private"},
        {name:"main.ts",isDir:false,path:path+"/main.ts",size:2531,mtime:1700000000000},
        {name:"notes.md",isDir:false,path:path+"/notes.md",size:150},
      ]});
    },
    readFile:async(machine:string,path:string)=>{
      read.set(host+":"+machine+":"+path);
      return JSON.stringify({path,content:"hello",bytes:5,language:"typescript",isBinary:false});
    },
  });
  const store=createKaxStore(fake("local") as unknown as KaxClient,fake("relay") as unknown as RelayFleetClient);
  store.settings.set({...store.settings(),installedPlugins:[id],remoteFeaturesExperiment:true});
  store.connectionState.set("connected");
  store.relayState.set("connected");
  store.remoteMachines.set([{machineId:"west",name:"West",online:true,capabilities:[],pathStyle:"windows"}]);
  function select(host:string) {
    const machineId=host==="local"?"local":"west";
    events[host](JSON.stringify({type:"session.list.result",sourceMachineId:machineId,
      sessions:[{machineId,sessionId:host,vendor:"codex",cwd:host==="local"?"/repo":"C:/Repo",state:"alive",lastSeq:0}]}));
    store.selectedSessionId.set(host);
    store.draftMode.set(false);
  }
  select("local");
  function enable(blocked=false) {
    const machine=store.activeSession()!.machineId;
    store.machinePlugins.set({[machine]:[{enabled:true,blocked:blocked?["policy"]:[],manifest:{
      id,name:"File Manager",version:"1",contributions:[{id:id+".editor",kind:"editor"}]}}]});
  }
  return <View class="flex-1 bg-background">
    <View class="flex-row gap-4">
      <Button testID="west" onPress={()=>select("relay")}><Text>West</Text></Button>
      <Button testID="enable" onPress={()=>enable()}><Text>Enable</Text></Button>
      <Button testID="block" onPress={()=>enable(true)}><Text>Block</Text></Button>
      <Button testID="hold" onPress={()=>{hold=true;}}><Text>Hold</Text></Button>
      <Button testID="release" onPress={()=>finish()}><Text>Release</Text></Button>
      <Button testID="info" onPress={()=>events.local(JSON.stringify({type:"daemon.info.result",machineId:"desktop"}))}><Text>Info</Text></Button>
      <Text>{read()}</Text>
    </View>
    {store.hasReferenceColumn()?<ReferenceColumn store={store}/>:<SessionColumn store={store}/>}
  </View>;
});

import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { SessionColumn } from "./src/components/SessionColumn";
import { ChatList } from "./src/components/ChatList";
import { ReferenceColumn } from "./src/components/ReferenceColumn";
import { WorkspaceDialogHost } from "./src/components/pages/WorkspacePageHost";

mount(()=>{
  const read=signal("");
  const listed=signal("");
  const sidebar=signal(false);
  const id="kax.remote-file-manager";
  const events:Record<string,(raw:string)=>void>={};
  let hold=false;
  let finish=()=>{};
  const fake=(host:string)=>({
    onEvent(fn:(raw:string)=>void){events[host]=fn;},
    listDir:async(machine:string,path:string)=>{
      listed.set(host+":"+machine+":"+path);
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
    const machine=store.activeSession()!.origin==="local"?store.daemonInfo()?.machineId || "local":store.activeSession()!.machineId;
    store.machinePlugins.set({[machine]:[{enabled:true,blocked:blocked?["policy"]:[],manifest:{
      id,name:"File Manager",version:"1",contributions:[{id:id+".editor",kind:"editor",title:"Files",scope:{min:"project",max:"session"}}]}}]});
  }
  function shop() {
    enable();
    store.workspaceDialog.set("plugins");
    store.localProjects.set([{origin:"local",projectId:"app",path:"/repo",name:"App"},
      {origin:"local",projectId:"docs",parentProjectId:"app",path:"/docs",name:"Docs"},
      {origin:"local",projectId:"unrelated",path:"/other",name:"Other"}]);
  }
  function team() {
    select("relay");
    const createdAt="2026-01-01";
    store.remoteMachines.set(["west","east"].map(machineId=>({machineId,name:machineId,online:true,capabilities:[],pathStyle:"windows"})));
    const checkouts=["west","east"].map(machineId=>({machineId,projectId:"app",daemonProjectId:"checkout",
      path:"C:/Repo",checkoutId:machineId,createdAt}));
    store.shared.workspaces.set([{workspaceId:"team",role:"owner",name:"Team",projects:[
      {projectId:"app",workspaceId:"team",name:"App",checkouts,createdAt}]}]);
    store.shared.selected.set("team");
    shop();
    store.machinePlugins.update(rows=>({...rows,east:rows.west}));
  }
  return <View class="flex-1 bg-background">
    <View class="flex-row flex-wrap gap-4">
      <Button testID="shop" onPress={shop}><Text>Store</Text></Button>
      <Button testID="team" onPress={team}><Text>Team</Text></Button>
      <Button testID="zh-files" onPress={()=>store.settings.update(s=>({...s,locale:"zh-CN"}))}><Text>中文</Text></Button>
      <Button testID="sidebar" onPress={()=>sidebar.set(true)}><Text>Sidebar</Text></Button>
      {["west","east"].map(host=><Button testID={"sidebar-"+host}
        onPress={()=>store.selectSidebarMachine(host)}><Text>{host}</Text></Button>)}
      <Button testID="forget" onPress={()=>store.localProjects.set([])}><Text>Forget</Text></Button>
      <Button testID="register" onPress={()=>store.localProjects.set([{name:"Example",origin:"local",projectId:"repo",path:"/repo"}])}><Text>Register</Text></Button>
      <Button testID="missing" onPress={()=>events.local(JSON.stringify({type:"session.list.result",sessions:[]}))}><Text>Missing</Text></Button>
      <Button testID="switch" onPress={()=>store.selectSession("another")}><Text>Switch</Text></Button>
      <Button testID="offline" onPress={()=>store.remoteMachines.update(rows=>rows.map(m=>({...m,online:!m.online})))}><Text>Offline</Text></Button>
      <Button testID="disable-east" onPress={()=>store.machinePlugins.update(rows=>({...rows,east:[]}))}><Text>Disable East</Text></Button>
      <Button testID="uninstall" onPress={()=>store.settings.update(s=>({...s,installedPlugins:[],locale:"ja"}))}><Text>Uninstall</Text></Button>
      <Button testID="ended" onPress={()=>events.local(JSON.stringify({type:"session.list.result",sessions:[
        {sessionId:"local",machineId:"local",vendor:"codex",cwd:"/repo",state:"dead",parentSessionId:"main",lastSeq:0}]}))}><Text>Ended</Text></Button>
      <Text>{listed()}</Text>
      <Button testID="west" onPress={()=>select("relay")}><Text>West</Text></Button>
      <Button testID="enable" onPress={()=>enable()}><Text>Enable</Text></Button>
      <Button testID="block" onPress={()=>enable(true)}><Text>Block</Text></Button>
      <Button testID="hold" onPress={()=>{hold=true;}}><Text>Hold</Text></Button>
      <Button testID="release" onPress={()=>finish()}><Text>Release</Text></Button>
      <Button testID="info" onPress={()=>events.local(JSON.stringify({type:"daemon.info.result",machineId:"desktop"}))}><Text>Info</Text></Button>
      <Text>{read()}</Text>
    </View>
    <View class="flex-1 flex-row">
      {sidebar()?<View class="w-[300px]"><ChatList store={store}/></View>:null}
      {store.hasReferenceColumn()?<ReferenceColumn store={store}/>:<SessionColumn store={store}/>}
    </View>
    <WorkspaceDialogHost store={store}/>
  </View>;
});

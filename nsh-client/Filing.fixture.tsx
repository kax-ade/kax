import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { DEFAULT_SETTINGS } from "./src/settings";
import { createKaxStore } from "./src/store";
import { Sidebar } from "./src/components/Sidebar";
import { ArchivedPage } from "./src/components/pages/ArchivedPage";

mount(()=>{
  let receive!:(raw:string)=>void;
  let remote!:(raw:string)=>void;
  const rows=["Review the build","Check the logs","Compare release notes"].map((name,i)=>({
    sessionId:"test-"+i,machineId:"local",vendor:"codex",name,title:name,state:"dead",
    cwd:"/repo",modifiedAt:new Date(Date.now()-[45,32,12][i]*86400000).toISOString(),lastSeq:1,
  }));
  let seq=0;
  const store=createKaxStore({
    attachSession(){},
    onEvent(fn:typeof receive) {receive=fn;},
    renameSession(sessionId:string,name:string) {
      const requestId="name-"+(++seq);
      const summary={...rows.find(r=>r.sessionId===sessionId),name,userNamed:true};
      setTimeout(()=>receive(JSON.stringify({type:"session.lifecycle",sessionId,requestId,change:"created",summary})),0);
      return requestId;
    },
    setDone(sessionId:string,done:boolean) {
      const requestId="file-"+(++seq);
      const summary={...rows.find(r=>r.sessionId===sessionId),done};
      setTimeout(()=>receive(JSON.stringify({type:"session.lifecycle",sessionId,requestId,change:"created",summary})),0);
      return requestId;
    },
  } as unknown as KaxClient,{
    onEvent(fn:typeof remote){remote=fn;},
    reconnectProject(machineId:string,projectId:string){
      remote(JSON.stringify({type:"project.lifecycle",change:"health",sourceMachineId:machineId,
        project:{machineId,projectId,health:"ok"}}));
    },
  } as unknown as RelayFleetClient);
  store.settings.set(DEFAULT_SETTINGS);
  store.connectionState.set("connected");
  store.draftMode.set(true);
  receive(JSON.stringify({type:"project.list.result",projects:[
    {machineId:"local",projectId:"test",name:"Example project",path:"/repo"},
    {machineId:"local",projectId:"other",parentProjectId:"test",name:"Other",path:"/other"},
  ]}));
  receive(JSON.stringify({type:"session.list.result",sessions:rows}));
  function workspace(localFolder=true) {
    store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
    store.relayState.set("connected");
    const machines=["Alpha","Beta"].map(name=>({name,machineId:name,online:true,capabilities:[]}));
    store.remoteMachines.set(machines);
    const createdAt="2026-01-01";
    const checkouts=machines.filter(m=>localFolder || m.machineId!=="Alpha").map(({machineId})=>({machineId,projectId:"demo",daemonProjectId:"checkout",
      path:"/demo",checkoutId:machineId,createdAt}));
    if (localFolder) checkouts.push({...checkouts[0],path:"/other",checkoutId:"other",daemonProjectId:"other"});
    store.shared.workspaces.set([{workspaceId:"team",role:"owner",name:"Team",projects:[
      {projectId:"demo",workspaceId:"team",name:"Example project",checkouts,createdAt}]}]);
    for (const {machineId} of machines) remote(JSON.stringify({type:"project.list.result",sourceMachineId:machineId,
      projects:[{machineId,projectId:"checkout",name:"Example project",path:"/demo",
        health:machineId==="Alpha"?"unreachable":"unauthenticated"}]}));
    store.shared.selected.set("team");
  }
  return <View class="flex-1 bg-background"><View class="flex-row flex-1">
    <View class="w-[300px]"><Sidebar store={store}/></View>
    {store.activeWorkspacePage()==="archived"?<ArchivedPage store={store}/>:null}
    </View>
    <Button testID="blank-chat" onPress={()=>{
      receive(JSON.stringify({type:"session.list.result",sessions:rows.map(r=>({...r,name:"",title:""}))}));
      receive(JSON.stringify({type:"session.event",sessionId:"test-0",seq:2,event:{kind:"user_message",data:{text:"Review\n  the release notes"}}}));
    }}><Text>Blank names</Text></Button>
    <Button testID="seed-archive" onPress={()=>{
      receive(JSON.stringify({type:"session.list.result",sessions:rows.map(row=>({...row,done:true}))}));
      store.openWorkspacePage("archived");
    }}><Text>File all</Text></Button>
    <Button testID="switch-team" onPress={()=>workspace()}><Text>Team view</Text></Button>
    <Button testID="ask-local" onPress={()=>receive(JSON.stringify({
      type:"mention.state",sessionId:"test-0",pending:{"local-nsh":12,peer:3},
    }))}><Text>Ask</Text></Button>
    <Button testID="answer-local" onPress={()=>receive(JSON.stringify({
      type:"mention.state",sessionId:"test-0",pending:{peer:3},
    }))}><Text>Answer</Text></Button>
    <Button testID="remote-only" onPress={()=>workspace(false)}><Text>Remote only</Text></Button>
    <Button testID="select-beta" onPress={()=>store.machineFilter.set("Beta")}><Text>Browse Beta</Text></Button>
    <Button testID="library" onPress={()=>{
      const id="kax.gear-zero-assets";
      store.daemonInfo.set({machineId:"local"});
      store.settings.update(s=>({...s,installedPlugins:[id]}));
      store.machinePlugins.set({local:[{enabled:true,manifest:{id,name:"Gear Zero Assets",version:"1",contributions:[
        {kind:"editor",id:id+".editor",title:"Asset Library"},{kind:"service",id:id+".service"},
      ]}}]});
    }}><Text>Library</Text></Button>
    {store.activeReferenceTab()?.kind==="assets"?<Text>{store.activeReferenceTab()?.id}</Text>:null}
    <Button testID="browse-beta" onPress={()=>{
      const relayUrl="https://example.com";
      store.relayUrl.set(relayUrl);
      store.daemonInfo.set({machineId:"Alpha",bindings:[{machineId:"Alpha",relayUrl,workspaceId:"team"}]});
      store.machineFilter.set("Beta");
    }}><Text>Browse Beta from Alpha</Text></Button>
    {store.draftMode()?<Text>{[store.sidebarMachine()?.machineId,store.spawnOrigin(),store.draftMachine(),store.spawnCwd()].join(" ")}</Text>:null}
    {store.projectDialog()?<Text>{store.projectDialog()?.section}</Text>:null}
    {store.selectedSessionId()?<Text>{"Selected "+store.selectedSessionId()}</Text>:null}
    {store.machineSettingsTarget()?<Text>{store.machineSettingsTarget()?.machineId+" "+store.machineSettingsTarget()?.section}</Text>:null}
  </View>;
});

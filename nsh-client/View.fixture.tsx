import { keymap, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { ChatList } from "./src/components/ChatList";
import { DaemonAddress } from "./src/components/DaemonAddress";
import { WorkspaceSettingsPage } from "./src/components/pages/WorkspaceSettingsPage";
import { createKaxStore } from "./src/store";
import { DEFAULT_SETTINGS, normalizeSettings } from "./src/settings";

mount(()=>{
  const store = createKaxStore();
  const settings = signal(DEFAULT_SETTINGS);
  const wide = signal(true);
  const privacy=signal(false);
  const reconnects=signal(0);
  const restricted=signal(false);
  const log = signal("");
  const history = signal("all");
  const view = {...store,settings,
    liveRelayOnly:()=>restricted(),
    saveRelayOnly:async(account:{accountId:string},next:boolean)=>{
      store.relayAccounts.update(rows=>rows.map(a=>a.accountId===account.accountId?{...a,relayOnly:next}:a));
      if(next){restricted.set(true);reconnects.update(n=>n+1);}
    },
    disconnect:async()=>log.set("local disconnect"),
    connect:async()=>log.set("local connect"),
    disconnectRelay:async()=>{
      store.machineFilter.set("all");
      store.relayState.set("disconnected");
      log.set("relay disconnect");
    },
    connectRelay:async(id?:string)=>log.set("dial "+id),
    relayReconnecting:()=>store.relayState()==="connecting",
    updateSettings: (patch:Partial<typeof DEFAULT_SETTINGS>)=>{
    const next = normalizeSettings({...settings(),...patch});
    settings.set(next);
    return next;
  }};
  store.daemonInfo.set({machineId:"m"});
  store.connectionState.set("connected");
  store.daemonUrl.set("ws://localhost:9000");
  store.openWorkspacePage("workspaceSettings");
  const folders = [
    {machineId:"m",projectId:"one",name:"Studio",path:"/code/Client"},
    {machineId:"m",projectId:"two",parentProjectId:"one",name:"Backend",path:"/code/Server"},
    {machineId:"b",projectId:"three",name:"Remote project",path:"/Remote"},
  ];
  const origin = {sessionId:"parent",machineId:"m",vendor:"claude",method:"seeded"} as const;
  const sources:Partial<import("./src/types").SessionSummary>[] = [
    {spawnSource:"kax",spawnSourceDetail:"Ann",branchedFrom:{...origin,title:"Fix Login"}},
    {spawnSource:"kax",branchedFrom:origin},
    {spawnSource:"constructor",spawnSourceDetail:"Editor"},
    {spawnSource:"__proto__"},
  ];
  const rows = Array.from({length:12},(_,i)=>({
    ...sources[i],
    sessionId:"id"+i,machineId:"m",vendor:"codex",projectId:"one",cwd:i===11?"/code/Server/src":"/code/Client/src",
    title:"Session "+(i+1),lastSeq:0,startedAt:new Date(Date.now()-i*86400000).toISOString(),
    modifiedAt:i===8 ? new Date(Date.now()+1000).toISOString() : undefined,
    titlePending:i===7,
  }));
  keymap.bind("f6",()=>view.updateSettings({locale:"zh-CN"}),{when:"always",forFocus:true});
  keymap.bind("f7",()=>store.relayAccounts.update(rows=>rows.map(a=>({...a,userId:"replacement"}))),{when:"always",forFocus:true});
  keymap.bind("f8",()=>store.relayAccounts.update(rows=>rows.map(a=>({...a,relayOnly:true}))),{when:"always",forFocus:true});
  return <View class="flex-1 flex-row" onLayout={e=>wide.set(e.bounds.size.width>=760)}>
    {wide() ? <View class="w-[290px]">
      <Button testID="privacy" onPress={()=>privacy.set(true)}><Text>Privacy</Text></Button>
      <Button testID="remote" onPress={()=>{
        store.machineFilter.set("b");
        store.relayUrl.set("wss://server.test");
        store.relayState.set("connected");
        store.relayAccountId.set("alice");
        store.relayAccounts.set([{accountId:"alice",displayName:"Alice",userId:"a",relayUrl:"wss://server.test",signedOut:false,hasSecretKey:true}]);
        store.openWorkspacePage("workspaceSettings");
      }}><Text>Remote</Text></Button>
      <Button testID="keep" onPress={()=>{
        view.updateSettings({pinnedSessions:[JSON.stringify(["m","id7"])]});
        store.selectedSessionId.set("id11");
      }}><Text>Keep</Text></Button>
      <Button testID="retrying" onPress={()=>store.relayState.set("connecting")}><Text>Retrying</Text></Button>
      <Button testID="older" onPress={()=>history.set("older")}><Text>Older</Text></Button>
      <Button testID="pending" onPress={()=>history.set("pending")}><Text>Pending</Text></Button>
      <Button testID="mixed" onPress={()=>{
        const base={sort:"created",groupBy:"project",pageSize:25} as const;
        view.updateSettings({machineSessionViews:{m:{...base,window:"7d"},b:{...base,window:"1m"},c:{...base,window:"7d"}}});
        history.set("mixed");
      }}><Text>Mixed</Text></Button>
      {history()==="mixed"?<Text>{["m","b","c"].map(id=>settings().machineSessionViews[id]?.window).join("/")}</Text>:null}
      <Text>{log()}</Text>
      <ChatList store={{...view,projects:()=>folders,filteredSessions:()=>history()==="mixed"?[rows[11],
        {...rows[11],machineId:"b",projectId:"three",cwd:"/Remote",sessionId:"r",startedAt:"2020-01-01T00:00:00Z",title:"Old remote"}]:
        history()==="older"?[rows[11]]:
        history()==="pending"?[rows[11],rows[7]]:[...rows,
        {...rows[11],machineId:"b",projectId:"three",cwd:"/Remote",sessionId:"r",title:"Older remote chat"}]}}/>
    </View> : null}
    {privacy()?<View class="flex-1 p-4 gap-3"><DaemonAddress store={view}/><Text>Reconnects: {reconnects()}</Text></View>:<WorkspaceSettingsPage store={view}/>}
  </View>;
});

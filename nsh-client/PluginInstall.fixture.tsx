import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { PluginStorePage } from "./src/components/pages/PluginStorePage";

mount(()=>{
  const mode=signal("ok");
  const sent=signal("None");
  const pixel="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const id="demo.paint", version="2.0.0", publishedAt="2026-12-15T00:00:00Z";
  const manifest={id,name:"Paint",version,engines:{kax:"*"},permissions:["network"],contributions:[]};
  const editor={...manifest,contributions:[{kind:"editor",entry:"frame/demo.paint.editor.html",title:"Paint",
    id:"demo.paint.editor",scope:{min:"project",max:"session"}}]};
  function fake(remote:boolean) {
    let receive:(s:string)=>void;
    return {
      onEvent(handler:typeof receive) {receive=handler;},
      async pluginIcon(machine:string,plugin:string,path:string) {
        sent.set([remote?"relay":"local",machine,plugin,path].join(":"));
        if (remote) throw Error("unavailable");
        await new Promise<void>(resolve=>setTimeout(resolve,300));
        return pixel;
      },
      pluginAction(machine:string,raw:string) {
        const data=JSON.parse(raw);
        if (mode()==="fail" && data.answering) throw Error("Permission reply refused");
        const requestId="fixture-"+Math.random();
        sent.set([remote?"relay":"local",machine,data.kind??data.answering,data.enabled??""].join(":"));
        setTimeout(()=>receive(JSON.stringify({type:"machine.plugins.result",requestId,machineId:machine,
          sourceMachineId:machine,plugins:[{enabled:data.enabled??false,manifest:mode()==="switch"?editor:manifest,
            question:mode()==="switch" || mode()==="held"?undefined:"q1"}],
          installed:data.kind?{pluginId:id,version,permissionsChanged:true,question:"q1",
            addedPermissions:mode()==="unknown"?undefined:mode()==="removed"?[]:["network"]}:undefined})),30);
        return requestId;
      },
    };
  }
  const store=createKaxStore(fake(false) as unknown as KaxClient,fake(true) as unknown as RelayFleetClient);
  store.daemonInfo.set({machineId:"desk",kaxVersion:"0.2.25"});
  store.connectionState.set("connected");
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  store.relayState.set("connected");
  store.remoteMachines.set([{machineId:"worker",name:"Worker",online:true,capabilities:[]}]);
  store.shared.permissions.set({worker:"write"});
  store.shared.manageable.set(new Set(["worker"]));
  store.machinePlugins.set({desk:[],worker:[]});
  store.catalog.fetch=async()=>JSON.stringify({entries:[{id,displayName:"Paint",publisher:"demo",
    iconUrl:"/registry/v1/plugins/demo.paint/icon",latest:{version,engines:manifest.engines,publishedAt}}]});
  store.catalog.readIcon=async(_,plugin)=>plugin===id?pixel:null;
  Object.assign(store.catalog,{readVersion:async()=>{
    const m=mode();
    if (m==="slow") await new Promise<void>(resolve=>setTimeout(resolve,800));
    return JSON.stringify({id,version,manifest:m==="mismatch"?{...manifest,id:"demo.other"}:manifest,
      assets:m==="missing"?[]:[{platform:"any",sizeBytes:12,sha256:"a".repeat(64),url:"/test"}],
      yanked:m==="yanked",publishedAt});
  }});
  Object.assign(store,{pickPluginFile:async()=>"C:/packages/paint.tgz"});
  return <View class="flex-1 bg-background">
    <View class="flex-row gap-3">
      <Button testID="assets" onPress={()=>{
        const plugin={manifest:editor,enabled:true};
        store.machinePlugins.set({desk:[{...plugin,iconFile:"icon.svg"}],worker:[{...plugin,iconFile:"icon.png"}]});
      }}><Text>Images</Text></Button>
      <Button testID="art" onPress={()=>{
        const provider={kind:"agentProvider",provider:{providerId:"codex"}};
        const icon={glyph:"canvas",tone:"violet"};
        store.machinePlugins.set({desk:[
          {manifest:{...manifest,icon,id:"kax.codex",name:"Codex",contributions:[provider]},enabled:true},
          {manifest:{...manifest,icon,contributions:[provider]},enabled:true},
          {manifest:{...editor,id:"demo.layout",name:"Layout"},enabled:true},
        ]});
      }}><Text>Art</Text></Button>
      <Button testID="switch" onPress={()=>{
        mode.set("switch");
        store.settings.set({...store.settings(),installedPlugins:[id]});
        store.machinePlugins.set({desk:[{manifest:editor,enabled:true}],worker:[{manifest:editor,enabled:false}]});
      }}><Text>Roster</Text></Button>
      <Button testID="member" onPress={()=>store.shared.manageable.set(new Set())}><Text>Member</Text></Button>
      <Button testID="read-only" onPress={()=>store.shared.permissions.set({worker:"read"})}><Text>Observer</Text></Button>
      <Button testID="held" onPress={()=>{
        mode.set("held");
        store.settings.set({...store.settings(),installedPlugins:[id]});
        store.machinePlugins.set({desk:[{manifest,enabled:false,question:"held1"}]});
      }}><Text>Held</Text></Button>
      <Button testID="theme" onPress={()=>{
        store.settings.set({...store.settings(),installedPlugins:[id],disabledAppPlugins:[]});
        store.machinePlugins.set({desk:[{manifest:{...manifest,contributions:[{kind:"theme"}]},
          enabled:false,installed:{source:"bundled"}}]});
      }}><Text>Theme</Text></Button>
      <Button testID="bundled" onPress={()=>{
        const zero="kax.zero-theme";
        store.updateSettings({installedPlugins:[zero],disabledAppPlugins:[]});
        store.machinePlugins.set({desk:[{manifest:{...manifest,id:zero,name:"Gear Zero Theme",
          contributions:[{id:zero+".zero",kind:"theme"}]},enabled:false,installed:{source:"bundled"}}]});
      }}><Text>Zero</Text></Button>
      {["ok","mismatch","missing","yanked","slow","removed","unknown","fail"].map(m=>
        <Button testID={m} onPress={()=>mode.set(m)}><Text class="text-foreground">{m}</Text></Button>)}
      <Text class="text-foreground">{sent()}</Text>
    </View>
    <Text class="text-foreground">{store.palette.active().name+" · "+store.settings().fonts.body}</Text>
    <PluginStorePage store={store}/>
  </View>;
});

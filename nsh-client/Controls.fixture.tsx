import { keymap, mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import { SessionRow } from "./src/components/ChatList";
import { DraftPanel } from "./src/components/transcript/DraftPanel";
import { WorkspacePageHost } from "./src/components/pages/WorkspacePageHost";
import { ProjectSettings } from "./src/components/pages/ProjectSettings";
import { createKaxStore } from "./src/store";

mount(() => {
  const store = createKaxStore();
  store.daemonInfo.set({machineId:"local"});
  store.localProjects.set([
    {projectId:"a",machineId:"local",name:"My app",path:"C:/work/kax"},
    {projectId:"b",machineId:"local",name:"Design",path:"C:/design"},
    {projectId:"c",machineId:"local",parentProjectId:"b",name:"Images",path:"C:/assets"},
  ]);
  store.connectionState.set("connected");
  store.openNewChatDraft("C:/work/kax","local");
  store.spawnVendor.set("claude");
  store.catalogs.set(new Map([["local",[
    {vendor:"codex",id:"example",label:"Example",efforts:["low","medium","high","xhigh","max","ultra"],defaultEffort:"medium"},
    {vendor:"claude",id:"gateway/gpt-5",label:"Gateway",origin:"endpoint"},
    {vendor:"claude",id:"sonnet",label:"Sonnet",origin:"cli",resolvedModel:"claude-sonnet-4-5-20250929"},
    {vendor:"claude",id:"sonnet[1m]",label:"Sonnet (1M context)"},
    {vendor:"claude",id:"opus[1m]",label:"Opus (1M context)",origin:"cli"},
  ]]]));
  keymap.bind("f3",()=>store.settings.update(s=>({...s,locale:"en"})),{when:"always",forFocus:true});
  keymap.bind("f4",()=>store.settings.update(s=>({...s,locale:"ja"})),{when:"always",forFocus:true});
  keymap.bind("f5",()=>store.spawnVendor.set("future" as ReturnType<typeof store.spawnVendor>),{when:"always",forFocus:true});
  keymap.bind("f9",()=>store.spawnMachineId.set("previous-local"),{when:"always",forFocus:true});
  keymap.bind("f8",()=>store.remoteMachines.set([{machineId:"worker-west-0135",name:"West laptop",online:true,capabilities:[]}]),{when:"always",forFocus:true});
  const fixture: typeof store = {
    ...store,
    previewFolder: async path => {
      if(path.startsWith("C:/denied")) throw Error("Access denied");
      return path.replace(/\/subfolder$/, "");
    },
    updateSettings: () => store.settings(),
    changeProject: async action => {
      if ("remove" in action) throw new Error("not supported");
      const project = {projectId:action.path, name:"Fresh", path:action.path, machineId:"local",parentProjectId:action.parent};
      store.localProjects.update(rows => [...rows,project]);
      return project;
    },
  };
  keymap.bind("f6",()=>store.catalogs.update(c=>new Map(c).set("local",[
    ...c.get("local")!,{vendor:"claude",id:"latest",label:"Latest"},
  ])),{when:"always",forFocus:true});
  keymap.bind("f7",()=>store.catalogs.set(new Map([["local",[
    {vendor:"claude",id:"base",label:"Base"},
    {vendor:"claude",id:"v1",label:"V1"},
    {vendor:"claude",id:"v2",label:"V2"},
    {vendor:"claude",id:"v.2",label:"V.2"},
  ]]])),{when:"always",forFocus:true});
  return (
    <View class="flex-1">
      {store.machineSettingsTarget()?.section==="providers"?<Text>Opened provider settings</Text>:null}
      <View class="w-[308px]">
        <Button testID="fresh-draft" onPress={()=>{
          store.cancelDraft();
          store.openNewChatDraft("C:/work/kax","local");
        }}><Text>Fresh draft</Text></Button>
        <View class="flex-row gap-2">
          <Button testID="zh" onPress={()=>store.settings.update(s=>({...s,locale:"zh-CN"}))}><Text>中文</Text></Button>
          <Button testID="large-catalog" onPress={()=>store.catalogs.set(new Map([["local",
            Array.from({length:30},(_,i)=>({vendor:"claude" as const,id:"choice-"+i,label:"Choice "+i,description:"Model "+i})),
          ]]))}><Text>More</Text></Button>
          <Button testID="implicit" onPress={()=>store.catalogs.set(new Map([["local",[
            {vendor:"claude",id:"default",label:"Default",efforts:["low","medium","high"]},
            {vendor:"claude",id:"single",label:"Single",efforts:["max"]},
          ]]]))}><Text>Implicit</Text></Button>
          <Button testID="defaults" onPress={()=>store.catalogs.set(new Map([["local",[
            {vendor:"claude",id:"default",label:"Default",efforts:["low","medium","high"],defaultEffort:"medium"},
            {vendor:"claude",id:"alternate",label:"Alternate",efforts:["low","medium","high"],defaultEffort:"high"},
          ]]]))}><Text>Defaults</Text></Button>
          <Button testID="no-cli" onPress={()=>{
            store.spawnVendor.set("claude");
            store.daemonInfo.set({machineId:"local",unavailable:[{vendor:"claude",reason:"No usable claude.exe at this path"}]});
          }}><Text>Missing</Text></Button>
        </View>
        <SessionRow store={store} session={{
          vendor: "codex", sessionId: "fixture", lastSeq: 1, machineId: "worker-west-0135",origin:"relay",
          model:"vendor/large-reasoning-model-with-a-long-name",
          endpoint:"https://user:p@ss@proxy.test/v1?token=secret#part",
          spawnSource:"codex-cli",startedAt:new Date(Date.now()-7200000).toISOString(),
          title: "Example session", cwd: "C:/work/kax", modifiedAt: new Date().toISOString(),
        }} />
      </View>
      {store.activeWorkspacePage() ? <WorkspacePageHost store={fixture}/> : <DraftPanel store={fixture} />}
      {store.projectDialog() ? <ProjectSettings store={fixture}/> : null}
    </View>
  );
});

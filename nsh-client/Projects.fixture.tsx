import { mount, Text, View, signal } from "nsh";
import { Button } from "nsh/base";
import { ChatList } from "./src/components/ChatList";
import { WorkspaceDialogHost, WorkspacePageHost } from "./src/components/pages/WorkspacePageHost";
import { ProjectSettings } from "./src/components/pages/ProjectSettings";
import type { ProjectInfo } from "./src/types";
import { createKaxStore } from "./src/store";
import { sharedProjectStore } from "./src/sharedProjects";
import { sharedFolders } from "./src/projects";

mount(() => {
  const store = createKaxStore();
  const registered = signal(false);
  const manage = signal(false);
  const projects = signal<ProjectInfo[]>([]);
  const actions = signal<string[]>([]);
  let complete: (()=>void)|undefined;
  const requests=signal<string[]>([]);
  const directory = [{userId:"me",role:"member",displayName:"Avery"},{userId:"other",role:"member",displayName:"Taylor"}];
  let members = [{...directory[0],role:"owner"}];
  const existing = signal(false);
  let batchMoves=false;
  let failNext = false;
  let refusePermissions=false;
  let movedBeta=false;
  let accessAttempt = 0;
  let withdraw = false;
  const fixtureTree = ():string => JSON.stringify({workspaces:fake.workspaces()});
  const fake = sharedProjectStore({
    relayUserId:"me",relayUrl:null,updateWorkspace:async()=>"",
    workspaceMembers:async () => JSON.stringify(directory),
    projectMembers:async () => {
      if (refusePermissions) {refusePermissions=false;throw Error("Could not refresh members");}
      return JSON.stringify(members);
    },
    renameOrgProject:async (projectId,name) => JSON.stringify({projectId,name,workspaceId:"studio"}),
    deleteOrgProject:async id => { actions.update(a => [...a,"delete:"+id]); return ""; },
    setProjectRole:async (_,id,role) => {
      members = members.filter(m => m.userId !== id);
      if (role) members.push({...directory.find(m => m.userId === id)!,role});
      return "";
    },
    transferProjectOwnership:async (_,id) => {
      members = [{...directory.find(m => m.userId === id)!,role:"owner"}];
      return "";
    },
    orgTree: async () => fixtureTree(), createOrgProject:async () => "",
    machineAccess:async () => {
      if (accessAttempt) {
        const attempt=accessAttempt++;
        await new Promise<void>(resolve=>{complete=resolve;});
        if (attempt===1) throw Error("Internal relay failure");
        if (attempt===2) return "[]";
        return JSON.stringify([{machineId:"a",permission:"read"},{machineId:"b",permission:"none"}]);
      }
      return JSON.stringify(["a","b"].map(machineId=>({machineId,permission:"write",
        projectWorkspaceId:movedBeta ? (machineId==="b"?"another":"studio") : undefined})));
    },
    deleteCheckout:async id => {actions.update(a=>[...a,"unfile:"+id]);return "";},
    unregisterFolder:async (machine,id) => {actions.update(a=>[...a,"remove:"+machine+":"+id]);},
    createCheckout:async (projectId,machineId,path,daemonProjectId) => {
      actions.update(a=>[...a,"attach:"+projectId+":"+machineId+":"+daemonProjectId]);
      return JSON.stringify({projectId,machineId,path,daemonProjectId,checkoutId:"new",createdAt:stamp});
    },
    registerFolder:() => {},refreshSessions:() => {},
  }, store.remoteMachines);
  void fake.loadAccess();
  const workspace = {name:"Studio", workspaceId:"studio", role:"owner" as const, projects:[]};
  const stamp = "2026-12-01T00:00:00Z";
  const detected = ["Alpha", "Beta"].map(name => ({
    name, path: "C:/work/" + name, sessionCount: 3, lastActiveAt: "",
  }));
  const rows = Array.from({ length: 21 }, (_, i) => ({
    sessionId: String(i), title: `Chat ${i + 1}`, cwd: "C:/work/Sample", vendor: "codex",
    machineId: "m", lastSeq: 1,
  }));
  store.daemonInfo.set({machineId:"m"});
  store.connectionState.set("connected");
  store.daemonUrl.set("ws://127.0.0.1:7878");
  const managed: typeof store = { ...store, localProjects:projects,
      outage:{...store.outage,retry:async()=>{
        store.relayState.set("connecting");
        await new Promise<void>(resolve=>setTimeout(resolve,200));
        await fake.refresh();
        store.relayState.set("connected");
        store.outage.cached.set(false);
      }},
      browseLocal:()=>new Promise<string>((resolve,reject)=>{
        complete=()=>{
          if (failNext) { failNext=false; reject(new Error("Picker error")); }
          else resolve("C:/Picked");
          setTimeout(()=>actions.update(prev=>[...prev,"settled"]),0);
        };
      }),
      listed:()=>existing() ? ["a","b"].map(machineId=>({sessionId:machineId,machineId,vendor:"codex",cwd:"/app",lastSeq:0})) : [],
      switchWorkspace: (filter,id) => { fake.selected.set(id || ""); store.switchWorkspace(filter,id); },
      projects: () => fake.selected() ? sharedFolders(fake.workspaces()[0]) : projects(),
      shared:{...fake,
        create: async (id,name) => {
          actions.update(a => [...a,"create:"+name]);
          fake.workspaces.set([{...workspace,projects:[{workspaceId:id,projectId:"p",name,checkouts:[],createdAt:stamp}]}]);
          return "p";
        },
        add:async (id,projectId,machineId,path,confirm) => {
          if (existing()) return fake.add(id,projectId,machineId,path,confirm);
          actions.update(a => [...a,machineId+":"+path]);
          if (machineId === "b" && actions().length === 3) throw new Error("Beta is busy");
          fake.workspaces.update(ws => ws.map(w => ({...w,projects:w.projects.map(p => ({...p,checkouts:[...p.checkouts,
            {checkoutId:machineId,projectId,machineId,path,daemonProjectId:"d-"+machineId,createdAt:stamp}]}))})));
          return path;
        }},
      browseRemote: async (id,path,origin) => {
        if (id==="m" && origin!=="local") throw Error("Incorrect client");
        return path ? {path,parent:"/"+id,entries:path === "/"+id ? [{name:"code",path:path+"/code",isDir:true},
          {name:"notes.txt",path:path+"/notes.txt",isDir:false,size:8192}] : []} :
          {home:"/"+id,roots:[{name:"Home",path:"/"+id}]};
      },
      previewFolder: async path => {
        if (path==="C:/Repo/src" || path==="C:/Linked") return "C:/Repo";
        if (path === "C:/Rejected") throw Error("Access denied");
        if (batchMoves && path==="C:/Docs") await new Promise<void>(resolve=>{complete=resolve;});
        if (batchMoves && path==="C:/Source") {
          complete?.();
          await new Promise<void>(resolve=>setTimeout(resolve,20));
        }
        if (path === "C:/Delayed") await new Promise<void>(resolve=>{complete=resolve;});
        return path;
      },
      importableFolders: signal(detected),
      changeProject: async (action,allowed) => {
        if (allowed && !allowed()) throw Error("Selection changed");
        if ("remove" in action) {
          const folder = projects().find(p => p.projectId === action.remove)!;
          projects.update(ps => ps.filter(p => p.projectId !== action.remove));
          managed.importableFolders.set(detected.filter(f => !projects().some(p => p.path === f.path)));
          return folder;
        }
        const root = action.path==="C:/Repo/src" || action.path==="C:/Repo/test" ? "C:/Repo" : action.path;
        const name = root.split("/").pop()!;
        requests.update(rows=>[...rows,name]);
        if (name === "Delayed") actions.update(prev=>[...prev,"registered:Delayed"]);
        if (store.activeWorkspacePage() === "importProjects") {
          actions.update(prev=>[...prev,name]);
          if (name === "Alpha") await new Promise<void>(resolve=>{complete=resolve;});
        }
        if (failNext) {
          failNext=false;
          throw new Error("Folder unavailable");
        }
        const project = { projectId: name, name, machineId:"m", path: root, parentProjectId: name==="Legacy"?undefined:action.parent };
        projects.update(ps => [...ps.filter(p => p.projectId !== name), project]);
        if (action.path!=="C:/Repo/src" || store.activeWorkspacePage()!=="importProjects")
          managed.importableFolders.set(detected.filter(f => !projects().some(p => p.path === f.path)));
        if (withdraw) managed.importableFolders.set([]);
        return project;
      },
    };
  return <View class="flex-1">
    <Button testID="check-access" onPress={()=>{
      accessAttempt=1;
      fake.permissions.set(null);
      void fake.loadAccess();
    }}><Text>Check access</Text></Button>
    {store.selectedSessionId()?<Text>{"Selected: "+store.selectedSessionId()}</Text>:null}
    <Button testID="start" onPress={()=>{
      manage.set(true);
      existing.set(true);
      fake.workspaces.set([workspace]);
      managed.switchWorkspace("all","studio");
    }}><Text>Open shared workspace</Text></Button>
    <Button testID="scope-beta" onPress={()=>{movedBeta=true;void fake.loadAccess();}}>
      <Text>Move Beta</Text>
    </Button>
    <Button testID="disconnect-alpha" onPress={()=>store.remoteMachines.update(ms=>ms.filter(m=>m.machineId!=="a"))}>
      <Text>Disconnect Alpha</Text>
    </Button>
    <Button testID="offline-soon" onPress={()=>setTimeout(()=>store.remoteMachines.update(ms=>
      ms.map(m=>m.machineId==="a"?{...m,online:false}:m)),600)}><Text>Alpha goes offline</Text></Button>
    <Button testID="late-roster" onPress={()=>{
      const rows=store.remoteMachines();
      store.machineFilter.set("b");
      store.remoteMachines.set([]);
      setTimeout(()=>store.remoteMachines.set(rows),600);
    }}><Text>Load machines</Text></Button>
    <Button testID="peer-rename" onPress={()=>{
      for (const ms of [1000,2000,3000]) setTimeout(()=>fake.workspaces.update(rows=>rows.map(w=>({...w,
        projects:w.projects.map(p=>({...p,name:p.name+" East"}))}))),ms);
    }}>
      <Text>Rename remotely</Text>
    </Button>
    <View class="flex-row flex-wrap gap-1">
    <Button testID="zh-project" onPress={()=>store.settings.update(s=>({...s,locale:"zh-CN"}))}><Text>中文</Text></Button>
    <Button testID="withdraw" onPress={()=>{withdraw=true;complete?.();}}><Text>Withdraw</Text></Button>
    <Button testID="fail-next" onPress={()=>{failNext=true;}}><Text>Fail next</Text></Button>
    <Button testID="complete" onPress={()=>complete?.()}><Text>Complete</Text></Button>
    <Button testID="custom-daemon" onPress={()=>store.daemonUrl.set("ws://127.0.0.1:7879")}><Text>Reconnect</Text></Button>
    <Button testID="restart-engine" onPress={()=>store.daemonInfo.set({...store.daemonInfo(),pid:101})}><Text>Restart</Text></Button>
    <Button testID="files-editor" onPress={()=>{
      const id="kax.remote-file-manager";
      store.settings.update(s=>({...s,installedPlugins:[id],disabledAppPlugins:[]}));
      store.machinePlugins.set({m:[{enabled:true,blocked:[],manifest:{id,name:"Files",version:"1",
        contributions:[{id:id+".editor",kind:"editor",title:"Files",scope:{min:"project",max:"session"}}]}}]});
    }}><Text>Enable Files</Text></Button>
    <Button testID="remote-address" onPress={()=>store.daemonUrl.set("ws://worker.example:7878")}><Text>Custom daemon</Text></Button>
    <Button testID="replace-host" onPress={()=>store.daemonInfo.set({machineId:store.daemonInfo()?.machineId==="m"?"replacement":"m"})}><Text>Replace host</Text></Button>
    </View>
    <View class="flex-row">
    <Button testID="enroll" onPress={()=>store.daemonInfo.set({machineId:"m",bindings:[{machineId:"a",relayUrl:"https://relay.example"}]})}><Text>Enroll</Text></Button>
    <Button testID="browse-beta" onPress={()=>{
      store.relayUrl.set("https://relay.example");
      store.machineFilter.set("b");
    }}><Text>Browse Beta</Text></Button>
    </View>
    <Button testID="import" onPress={()=>store.openWorkspacePage("importProjects")}><Text>Import</Text></Button>
    {manage()?<View class="flex-row">{["src","test","linked","nested"].map(first=>
      <Button testID={"repo-folders-"+first} onPress={()=>managed.importableFolders.set(
        (first==="src"?["src","test"]:["test",first==="test"?"src":first]).map(name=>({
          name,path:name==="linked"?"C:/Linked":"C:/Repo/"+name,sessionCount:1,lastActiveAt:"",
        })))}>
        <Text>{first+" first"}</Text>
      </Button>)}</View>:null}
    <Button testID="batch-moves" onPress={()=>{batchMoves=true;}}><Text>Queue</Text></Button>
    <Button testID="detected-batch" onPress={()=>{
      const local=(name:string,parentProjectId?:string)=>({machineId:"m",projectId:name,name,path:"C:/"+name,parentProjectId});
      projects.set([local("Target"),local("Source"),local("Docs","Source")]);
      managed.importableFolders.set(["Delayed","Rejected","Beta"].map(name=>({name,path:"C:/"+name,sessionCount:1,lastActiveAt:""})));
    }}><Text>Batch</Text></Button>
    <Button testID="discover" onPress={()=>managed.importableFolders.update(rows=>[
      ...rows.map(row=>({...row,path:row.path.toLowerCase()})),
      {name:"Gamma",path:"C:/work/Gamma",sessionCount:1,lastActiveAt:""}
    ])}><Text>Discover</Text></Button>
    <Button testID="viewer" onPress={()=>fake.workspaces.update(rows=>rows.map(w=>({...w,role:"viewer"})))}>
      <Text>View only</Text>
    </Button>
    <Button testID="existing-projects" onPress={() => {
      store.relayAccountId.set("studio-account");
      store.relayState.set("connected");
      existing.set(true);
      store.remoteMachines.set(["a","b"].map(machineId=>({machineId,name:machineId==="a"?"Alpha":"Beta",online:true,capabilities:[]})));
      fake.workspaces.set([{...workspace,projects:["p","q"].map(projectId=>({
        workspaceId:"studio",projectId,name:projectId==="p"?"New":"Existing",createdAt:stamp,
        checkouts:projectId==="p"?[]:["a","b"].map(machineId=>({machineId,projectId,path:"/app",
          checkoutId:machineId,daemonProjectId:"d"+machineId,createdAt:stamp})),
      }))}]);
      fake.selected.set("studio");
      manage.set(true);
      store.openWorkspacePage("projects");
    }}><Text>Existing</Text></Button>
    <View class="flex-row">
    <Button testID="empty-hosts" onPress={() => {
      store.remoteMachines.set([]);
      store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
      store.relayState.set("connected");
      fake.workspaces.set([workspace]);
      fake.selected.set("studio");
      manage.set(true);
      store.openWorkspacePage("newProject");
    }}><Text>No hosts</Text></Button>
    <Button testID="connect-beta" onPress={()=>store.remoteMachines.set([{machineId:"b",name:"Beta",online:true,capabilities:[]}])}>
      <Text>Connect Beta</Text>
    </Button>
    <Button testID="failed-refresh" onPress={()=>{setTimeout(()=>{refusePermissions=true;},1000);}}><Text>Refuse refresh</Text></Button>
    <Button testID="outage" onPress={()=>setTimeout(()=>{
      store.outage.cached.set(true);
      fake.clear(true);
      store.relayState.set("disconnected");
      members=[{...directory[1],role:"owner"}];
      setTimeout(()=>{if (store.relayState()==="disconnected") void managed.outage.retry();},1200);
    },800)}><Text>Outage</Text></Button>
    <Button testID="shared" onPress={() => {
      store.relayAccountId.set("studio-account");
      store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
      store.relayState.set("connected");
      store.remoteMachines.set(["a","b"].map(machineId => ({machineId,name:machineId==="a"?"Alpha":"Beta",online:true,capabilities:[]})));
      fake.workspaces.set([workspace]);
      fake.selected.set("studio");
      manage.set(true);
      store.openWorkspacePage("newProject");
    }}><Text>Shared</Text></Button>
    </View>
    <Text>{actions().join(",")}</Text>
    {requests().length ? <Text>{"Submitted: "+requests().join(",")}</Text> : null}
    <Button testID="manage" onPress={() => { manage.set(true); store.openWorkspacePage("projects"); }}><Text>Manage</Text></Button>
    {manage() ? <WorkspacePageHost store={managed} /> : <View class="w-[308px]">
    <Button testID="register" onPress={() => registered.set(true)}><Text>Register</Text></Button>
    <Button testID="restore-oldest" onPress={()=>store.selectedSessionId.set("20")}><Text>Restore last chat</Text></Button>
    <ChatList store={{ ...store,
      projects: () => registered() ? [{ machineId: "m", projectId: "p", name: "MyProject", path: "C:/work/Sample" }] : [],
      filteredSessions: () => rows,
      selectSession:id=>actions.update(prev=>[...prev,"opened:"+id]),
    }} />
    </View>}
    <WorkspaceDialogHost store={managed}/>
    {store.projectDialog() ? <ProjectSettings store={managed} /> : null}
  </View>;
});

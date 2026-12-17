import { keymap, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { Sidebar } from "./src/components/Sidebar";
import { MachineSettingsDialog } from "./src/components/MachineSettingsDialog";
import { RelayAuthRequired } from "./src/components/RelayAuthRequired";
import { WorkspaceRail } from "./src/components/WorkspaceRail";
import { WorkspaceDialogHost, WorkspacePageHost } from "./src/components/pages/WorkspacePageHost";

mount(()=>{
  const requests=signal<string[]>([]);
  const north={workspaceId:"studio",name:"North",role:"owner" as const,projects:[]};
  let created="";
  let reason="";
  const store=createKaxStore({onEvent:()=>{}} as unknown as KaxClient,{
    onEvent:()=>{},cancelLogin:()=>{},relayUserId:"me",relayUrl:"https://workspace.invalid",
    refreshMachines:async()=>JSON.stringify({credentialRefusal:reason,displayName:"Alex",userId:"user-one",relayUrl:"https://workspace.invalid"}),
    enrolMachine:async(a:string,url:string,w:string|null,trust:boolean,key:string)=>{
      if (a!=="one" || url!=="https://workspace.invalid" || w!==null || !key) throw Error("Wrong target");
      if (!trust) throw Error("This trusted workspace requires consent.");
      requests.update(rows=>[...rows,"machine added"]);
      return "new";
    },
    disconnect:async()=>{requests.update(rows=>[...rows,"closed"]);},
    signOut:async(id:string,url:string,user:string)=>{
      if (url!=="https://workspace.invalid" || user!=="user-"+id) throw Error("Wrong account");
      requests.update(rows=>[...rows,"logout:"+id]);
      return false;
    },
    connectAccount:async(accountId:string)=>{
      requests.update(rows=>[...rows,"dial:"+accountId]);
      if (accountId==="three") await new Promise(resolve=>setTimeout(resolve,500));
      return JSON.stringify({accountId,relayUrl:"https://workspace.invalid",displayName:"Alex"});
    },
    workspaceAdmission:async(raw:string,url:string,user:string)=>{
      if (url!=="https://workspace.invalid" || user!=="me") throw Error("Wrong account");
      const action=JSON.parse(raw);
      if (action.kind==="consume" && action.code==="future-key") throw Error("invalid invite (HTTP 400)");
      if (action.kind==="consume" && action.code==="offline") throw Error("Server unavailable (HTTP 503)");
      if (action.kind==="public") return JSON.stringify([{workspaceId:"studio",name:"Already joined",memberCount:1},
        {workspaceId:"new",name:"Garden",memberCount:2}]);
      if (action.kind==="invitations") return JSON.stringify([{id:"offer",workspaceId:"third",workspaceName:"Studio",role:"viewer",
        invitedByDisplayName:"",invitedByUserId:"inviter-42",invitedUserId:"me",invitedUserDisplayName:"Alice",status:"pending",
        createdAt:"2026-01-01T12:00:00Z",decidedAt:null}]);
      requests.update(rows=>[...rows,action.kind+":"+(action.code ?? action.id ?? action.trustMode)]);
      created=action.name || "Joined";
      return JSON.stringify({...north,workspaceId:"two",name:created,trustMode:action.trustMode});
    },
    createOrgWorkspace:async(name:string)=>{
      requests.update(rows=>[...rows,name]);
      if (name==="Taken") throw Error("Name in use");
      created=name;
      return JSON.stringify({...north,workspaceId:"two",name});
    },
    orgTree:async()=>JSON.stringify({workspaces:[north,{...north,workspaceId:"two",name:created}]}),
    workspaceInvite:async()=>"[]",
  } as unknown as RelayFleetClient);
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  store.relayUrl.set("https://workspace.invalid");
  store.engine.poll=async()=>{};
  store.relayAccountId.set("one");
  store.officialRelay=()=>"";
  store.relayAccounts.set(["one","two","three","out"].map(accountId=>({
    accountId,userId:"user-"+accountId,displayName:accountId==="three"?"Jules":"Alex",
    relayUrl:"https://workspace.invalid",signedOut:accountId==="out",hasSecretKey:true,
  })));
  store.relayState.set("connected");
  store.remoteMachines.set(["east","west"].map(machineId=>({machineId,name:machineId,capabilities:[],online:true})));
  const publishedAt="2026-12-15T00:00:00Z";
  const manifest={id:"demo.paint",name:"Paint",version:"1.0.0",engines:{kax:"*"},permissions:[],contributions:[]};
  const installed={source:"registry",version:"1.0.0",installedAt:publishedAt,platform:"any"};
  store.machinePlugins.set({east:[{manifest,enabled:true,installed}],west:[{manifest,enabled:true}]});
  store.catalog.fetch=async()=>JSON.stringify({entries:[{id:manifest.id,publisher:"demo",displayName:"Paint",
    latest:{version:"2.0.0",engines:manifest.engines,publishedAt}}]});
  store.shared.workspaces.set([north]);
  store.shared.selected.set("studio");
  for(const [key,refusal] of [["f7","device-revoked"],["f6","account-suspended"]] as const) {
    keymap.bind(key,()=>{reason=refusal;void store.refreshRelayMachines();},{when:"always",forFocus:true});
  }
  store.updateSettings = patch => {
    store.settings.set({...store.settings(), ...patch});
    return store.settings();
  };
  return <View class="flex-1 flex-row bg-background">
    <WorkspaceRail store={store}/>
    <View testID="fixture-sidebar" class="w-[280px]"><Sidebar store={store}/></View>
    <View class="flex-1">
      <Button testID="fixture-zh" onPress={()=>store.updateSettings({locale:"zh-CN"})}><Text>中文</Text></Button>
      <Button testID="no-servers" onPress={()=>store.relayAccounts.set([])}><Text>Clear accounts</Text></Button>
      <Button testID="fixture-local" onPress={()=>store.switchWorkspace("local")}><Text>Open Local</Text></Button>
      <Button testID="fixture-scope" onPress={()=>store.remoteMachines.update(ms=>ms.map(m=>({...m,
        workspaceId:m.machineId==="west"?"studio":"elsewhere",online:false})))}>
        <Text>Scope machines</Text>
      </Button>
      <Button testID="fixture-outage" onPress={()=>{
        store.outage.lastRoster.set(Date.now());
        store.shared.permissions.set({east:"none",west:"read"});
        store.outage.cached.set(true);
        store.daemonInfo.set({machineId:"east",bindings:[{workspaceId:"studio",relayUrl:"https://workspace.invalid",machineId:"west"}]});
      }}><Text>Lost relay</Text></Button>
      <Button testID="fixture-empty" onPress={()=>store.remoteMachines.set([])}><Text>Empty roster</Text></Button>
      <Button testID="fixture-catalog" onPress={()=>void store.catalog.check(true)}><Text>Check catalog</Text></Button>
      {store.draftMode() && !store.activeWorkspacePage()?<Text>{"draft:"+store.shared.selected()+":"+store.spawnOrigin()+":"+store.draftMachine()}</Text>:null}
      <Button testID="many-workspaces" onPress={()=>store.shared.workspaces.set([north,
        ...Array.from({length:24},(_,i)=>({...north,workspaceId:String(i),name:"Team "+i}))])}>
        <Text>Load more workspaces</Text>
      </Button>
      <Text>{requests().join("|")}</Text>
      {store.requiresRelayAuth()?<RelayAuthRequired store={store} fetchImpl={async input=>{
        if (!String(input).startsWith("https://workspace.invalid/")) throw Error("Unexpected server");
        return new Response(JSON.stringify(String(input).endsWith("/auth/config")?
          {emailVerificationRequired:true,localLoginEnabled:false,clerkEnabled:true}:
          {product:"kax",apiVersion:"1.0.0"}));
      }}/>:store.activeWorkspacePage()?<WorkspacePageHost store={store}/>:null}
      <WorkspaceDialogHost store={store}/>
      <MachineSettingsDialog store={store}/>
    </View>
  </View>;
});

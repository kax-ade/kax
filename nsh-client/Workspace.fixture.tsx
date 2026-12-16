import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { WorkspaceSettingsPage } from "./src/components/pages/WorkspaceSettingsPage";
import { MachineSettingsDialog } from "./src/components/MachineSettingsDialog";
import { RelayOfflineBar } from "./src/components/RelayOfflineBar";
import { createKaxStore } from "./src/store";

mount(() => {
  const log = signal("");
  let finishShare:(()=>void)|undefined;
  let failShare=false;
  let exportCount=0;
  let withOrg=false;
  let archive = {id:"studio",name:"North",archiveEnabled:false,archiveMode:"raw",
    archiveRetentionDays:30,archiveQuotaBytes:1048577,recoveryMode:"none",orgRecoveryPublicKey:null};
  const users = ["Alex","Bao","Cam"].map(displayName=>({displayName,userId:displayName,createdAt:"2026-01-01T00:00:00Z"}));
  let members = [{...users[0],role:"owner"},{...users[1],role:"member"}];
  const permissions = {machineId:"Desktop",workspaceId:"studio",shared:true,trustMode:"trusted",
    roles:{owner:"write",admin:"write",member:"read",viewer:"none"},
    users:[{userId:"Bao",displayName:"Bao",workspaceRole:"member",effective:"read",grant:null as string|null}]};
  const workspace = {workspaceId:"studio", name:"North", role:"owner" as const,
    createdAt:"2026-01-01T12:00:00Z", trustMode:"trusted" as const, projects:[]};
  let emit!:(raw:string)=>void;
  let names=0;
  let defaultName:string|null="Workstation";
  let localEmit!:(raw:string)=>void;
  let localRequests=0;
  const store = createKaxStore({
    onEvent:(fn:typeof localEmit)=>{localEmit=fn;},
    machineName:(id:string,name:string|null,version:string|null)=>{
      const n=++localRequests;
      const requestId="local-"+n;
      const response=n===2?{type:"session.event",sessionId:"vcs",event:{kind:"error",data:{message:"Stale edit"}}}:
        {type:"machine.name.result",name:n===3?"Peer":name,hostname:"Laptop",version:"v"+n};
      log.set(id+":"+name+":"+version);
      setTimeout(()=>localEmit(JSON.stringify({...response,requestId})),1);
      return requestId;
    },
  } as unknown as KaxClient, {
    onEvent:(fn:typeof emit)=>{emit=fn;},
    machineName:(machineId:string,name:string|null,version:string|null)=>{
      if (machineId==="offline") throw Error("Unsupported");
      const requestId="name-"+(++names);
      if (version!==null) {
        if (version!=="v"+(names-1)) throw Error("Stale version");
        defaultName=name;
        log.set("default:"+machineId+":"+version+":"+name);
      }
      setTimeout(()=>{
        const result={type:"machine.name.result",requestId,sourceMachineId:machineId,
          name:defaultName,version:"v"+names,hostname:"Laptop"};
        emit(JSON.stringify({...result,sourceMachineId:"wrong",name:"Wrong host"}));
        emit(JSON.stringify(result));
      },1);
      return requestId;
    },
    connectAccount:async(accountId:string)=>JSON.stringify({accountId,relayUrl:"https://workspace.invalid",machines:[]}),
    orgTree:async()=>JSON.stringify({workspaces:[workspace]}),
    workspaceArchives:async()=>JSON.stringify({archives:(withOrg?["Org"]:["me","Bao"]).map(ownerUserId=>({
      sessionId:"chat-"+ownerUserId,id:"row-"+ownerUserId,workspaceId:"studio",ownerUserId,
      vendor:"codex",status:"partial",hasRawChunks:ownerUserId!=="Org",hasSealedChunks:ownerUserId==="Org",chunkCount:1,
      totalBytes:512,updatedAt:1735689600})),totalBytes:1024,quotaBytes:archive.archiveQuotaBytes}),
    archiveMachineKey:(machine:string)=>machine==="other"?"saved-key":"",
    saveAtif:async(id:string,text:string)=>{
      if(JSON.parse(text).schema_version!=="ATIF-v1.6") throw Error("Unexpected document");
      if(++exportCount===2) throw Error("Disk full");
      log.set("export:"+id);
      return false;
    },
    viewArchive:async(raw:string)=>{
      const request=JSON.parse(raw);
      if(request.id==="row-Org"){
        if(!request.shares?.length) return JSON.stringify({orgRecovery:true});
        if(request.shares.length!==4) throw Error("Shares do not open this archive.");
        return JSON.stringify({mode:"encrypted",events:[{kind:"assistant_text",data:{text:"Recovered transcript"}}]});
      }
      if(request.id==="row-Bao") return JSON.stringify({mode:"raw",portable:JSON.stringify({
        schema_version:"ATIF-v1.6",steps:[],extra:{kax:{format:"kax.portable-transcript",version:2,
          provider:"claude",revision:1,producedAt:"2026-10-13T00:00:00Z",producer:{name:"kaxd",reader:"history"},
          coverage:{complete:true,sourceBytes:0,omittedEvents:0}}}})});
      if(request.id!=="row-me" || request.workspaceId!=="studio") throw Error("Wrong archive");
      return JSON.stringify({mode:"raw",more:false,events:[
        {kind:"user_message",data:{text:"Where is the report?"}},
        {kind:"assistant_text",data:{text:"The report is ready."}},
      ]});
    },
    forkArchive:async(raw:string,url:string,user:string)=>{
      const req=JSON.parse(raw);
      if(req.sessionId!=="chat-me" || req.workspaceId!=="studio" || url!=="https://workspace.invalid" || user!=="me")
        throw Error("Wrong source");
      log.set("fork:"+req.targetMachineId+":"+req.cwd);
      return "forked";
    },
    deleteArchive:async(sessionId:string,url:string,user:string)=>{
      if(sessionId!=="chat-me" || url!=="https://workspace.invalid" || user!=="me") throw Error("Wrong account or archive");
      log.set("deleted:"+sessionId);
      return JSON.stringify({sessionId,deleted:true,deletedObjects:1});
    },
    workspaceArchiveSettings:async(id:string,patch:string|null)=>{
      if (patch) {
        const change = JSON.parse(patch);
        log.set([id,change.archiveMode,change.archiveRetentionDays,change.archiveQuotaBytes ?? "untouched"].join(":"));
        archive={...archive,...change};
      }
      return JSON.stringify(archive);
    },
    workspaceInvite:async(id:string,raw:string)=>{
      const action = JSON.parse(raw);
      const result = {workspaceId:id,role:action.role,expiresAt:"2099-01-01T00:00:00Z"};
      if (action.kind==="requests") return JSON.stringify([{workspaceId:id,id:"j",displayName:"Dee",userId:"dee",message:"Join studio"}]);
      if (action.kind==="links" || action.kind==="pending") return "[]";
      log.set([action.kind,action.role,action.email || action.user || action.link || action.days].join(":"));
      if (action.kind==="single") return JSON.stringify({...result,code:"sample+code"});
      if (action.kind==="reusable") return JSON.stringify({...result,code:"multi",id:"link",useCount:0,maxUses:action.uses,revokedAt:null,redemptions:[]});
      if (action.kind==="email") return JSON.stringify({...result,id:"mail",invitedUserDisplayName:"Ellis"});
      return "";
    },
    workspaceMembers:async()=>JSON.stringify(members),
    relayDirectory:async()=>JSON.stringify(users),
    machinePermissions:async(machineId:string)=>{
      if (machineId === "other") return "null";
      if (machineId === "offline") throw new Error("unavailable");
      return JSON.stringify(permissions);
    },
    machineAccess:async()=>JSON.stringify([{machineId:"Desktop",permission:"write",shared:permissions.shared,manage:true},
      {machineId:"other",permission:"write"}]),
    renameMachine:async(machineId:string,name:string|null,url:string,user:string)=>{
      if (user!=="me" || url!=="https://workspace.invalid") throw Error("Wrong account");
      log.set("rename:"+machineId+":"+name);
      return JSON.stringify({machineId,name:name ?? "Workstation",defaultName:"Workstation",nameOverridden:name!==null});
    },
    setMachinePermissions:async(machine:string,raw:string)=>{
      const action=JSON.parse(raw);
      if (action.roles) permissions.roles=action.roles;
      else if (action.userId) {
        permissions.users[0].grant=action.permission;
        permissions.users[0].effective=action.permission;
      } else {
        await new Promise<void>(resolve=>{finishShare=resolve;});
        if (failShare) {log.set("refused");throw Error("Sharing refused");}
        permissions.shared=action.shared;
      }
      log.set([machine,permissions.roles.viewer,permissions.users[0].effective].join(":"));
    },
    changeWorkspaceMember:async(id:string,person:string,role:string|null,adding:boolean)=>{
      log.set([id,person,role || "remove",adding?"add":"existing"].join(":"));
      members = members.filter(m=>m.userId!==person);
      if (role) members.push({...users.find(u=>u.userId===person)!,role});
      return "";
    },
    relayUserId:"me", relayUrl:"https://workspace.invalid",
    updateWorkspace: async (id:string, name:string|null, visibility:string|null, description:string|null) => {
      log.set(JSON.stringify([id,name,visibility,description]));
      return JSON.stringify({...workspace,name:name || workspace.name,visibility:visibility ?? "private",description});
    },
  } as unknown as RelayFleetClient);
  store.relayUrl.set("https://workspace.invalid");
  store.relayAccountId.set("alice");
  store.relayAccounts.set([{accountId:"alice",relayUrl:"https://workspace.invalid",userId:"me",
    signedOut:false,hasSecretKey:true,displayName:"Alice"}]);
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  store.relayState.set("connected");
  store.remoteMachines.set(["Desktop","other","offline"].map(machineId=>({machineId,name:machineId,online:true,capabilities:[],
    defaultName:machineId==="Desktop"?"Workstation":machineId,nameOverridden:machineId==="Desktop"})));
  store.shared.workspaces.set([workspace]);
  store.shared.selected.set(workspace.workspaceId);
  store.openWorkspacePage("workspaceSettings");
  return <View class="flex-1">
    <RelayOfflineBar store={store}/>
    <WorkspaceSettingsPage store={store}/>
    <MachineSettingsDialog store={store}/>
    <Text>{log()}</Text>
    <Button testID="bao-online" onPress={()=>emit(JSON.stringify({type:"presence",sourceMachineId:"Desktop",
      sessionId:"chat",viewers:[{userId:"Bao",name:"Bao Online",role:"observer",verified:true}]}))}>
      <Text>Connect Bao</Text>
    </Button>
    <Button testID="org-archive" onPress={()=>{withOrg=true;}}><Text>Org archive</Text></Button>
    <Button testID="local-name" onPress={()=>{
      store.connectionState.set("connected");
      store.daemonInfo.set({machineId:"home"});
      store.openMachineSettings("local","general","local");
      setTimeout(()=>store.daemonInfo.set({machineId:"home",kaxVersion:"new"}),1500);
    }}><Text>Local name</Text></Button>
    <Button testID="load-sharing" onPress={()=>void store.shared.loadAccess()}><Text>Load sharing</Text></Button>
    <Button testID="peer-machine" onPress={()=>setTimeout(()=>store.remoteMachines.update(rows=>rows.map(m=>
      m.machineId==="Desktop"?{...m,name:"Peer change"}:m)),1500)}><Text>Peer rename</Text></Button>
    <Button testID="finish-sharing" onPress={()=>finishShare?.()}><Text>Finish</Text></Button>
    <Button testID="fail-sharing" onPress={()=>{failShare=true;finishShare?.();}}><Text>Fail</Text></Button>
    <Button testID="machine-marks" onPress={()=>{
      store.outage.lastRoster.set(Date.now());
      store.daemonInfo.set({machineId:"Desktop",bindings:[
        {workspaceId:"studio",relayUrl:"https://workspace.invalid",machineId:"other"},
      ]});
      store.shared.permissions.set({Desktop:"none",other:"read"});
    }}><Text>Machine marks</Text></Button>
    <Button testID="outage" onPress={()=>emit(JSON.stringify({type:"nsh.relay.state",state:"disconnected",reason:"Transport closed"}))}><Text>Outage</Text></Button>
    <Button testID="revoke" onPress={()=>store.shared.workspaces.set([{...workspace,role:"viewer"}])}><Text>Viewer</Text></Button>
    <Button testID="private" onPress={()=>store.shared.workspaces.set([{...workspace,trustMode:"private"}])}><Text>Encrypted</Text></Button>
    <Button testID="switch" onPress={()=>{
      store.shared.workspaces.set([{...workspace,workspaceId:"second",name:"South"}]);
      store.shared.selected.set("second");
      store.openWorkspacePage("workspaceSettings");
    }}><Text>Switch</Text></Button>
  </View>;
});

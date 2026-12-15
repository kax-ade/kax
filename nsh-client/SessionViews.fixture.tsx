import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { SessionColumn } from "./src/components/SessionColumn";
import { Sidebar } from "./src/components/Sidebar";
import { WorkspaceDialogHost } from "./src/components/pages/WorkspacePageHost";
import type { KaxClient } from "kax-native";

mount(() => {
  let emit!: (raw:string) => void;
  const state=signal("");
  const sidebar=signal(false);
  const attachments=signal(0);
  const store = createKaxStore({
    onEvent(fn:typeof emit) {emit=fn;},
    attachSession(){attachments.update(n=>n+1);},
    setPermissionMode(_sessionId:string,mode:string) {
      emit(roster.replace('"lastSeq":0','"lastSeq":0,"permissionMode":"'+mode+'"'));
    },
    listWorktrees(projectId:string) {
      setTimeout(()=>emit(JSON.stringify({type:"worktree.list.result",projectId,worktrees:[{
        worktreeId:"tree",projectId,path:"/repo",ref:"feature/topic",isPrimary:false,
        status:{state:"clean",changedFiles:0},
      }]})),5);
    },
    worktreeAction(id:string,action:string) {
      state.set(action+":"+id);
      if(action==="discard") setTimeout(()=>emit(JSON.stringify({type:"session.event",sessionId:"vcs",
        requestId:"req",event:{kind:"error",data:{message:"Stop the running chat first."}}})),5);
      return action==="discard"?"req":"";
    },
    agentTerminal(sessionId:string,action:string) {
      if (action==="attach") {
        state.set("Attached");
        setTimeout(()=>emit(JSON.stringify({type:"pty.snapshot",sessionId,cols:80,rows:24,seq:1,
          truncated:false,dataB64:btoa("Session terminal\r\n> Review the release notes\r\n")})),10);
      } else if (action==="detach") state.set("Detached");
    },
  } as unknown as KaxClient);
  store.selectedSessionId.set("fixture");
  const roster = JSON.stringify({type:"session.list.result",sessions:[
    {sessionId:"fixture",machineId:"desktop-1",vendor:"codex",cwd:"/repo",state:"alive",lastSeq:0}]});
  emit(roster);
  const status=(files:{status:string;path:string}[])=>emit(JSON.stringify({
    type:"worktree.status",worktreeId:"tree",files,
    status:{state:files.length?"dirty":"clean",changedFiles:files.length},
  }));
  return <View class="flex-1">
    <View class="flex-row gap-2">
      <Button testID="term-demo" onPress={()=>{
        store.connectionState.set("connected");
        emit(roster.replace('"lastSeq":0','"lastSeq":0,"mode":"pty","status":"running"'));
      }}><Text>PTY</Text></Button>
      <Text>{state()}</Text>
      {sidebar()?<Text>{"Attachments: "+attachments()}</Text>:null}
      <Button testID="sidebar" onPress={()=>{
        emit(JSON.stringify({type:"project.list.result",projects:[{projectId:"alpha",name:"Alpha",path:"/repo"}]}));
        sidebar.set(true);
      }}><Text>Sidebar</Text></Button>
      <Button testID="diff-demo" onPress={()=>{
        store.connectionState.set("connected");
        emit(JSON.stringify({type:"project.list.result",projects:[{projectId:"alpha",name:"Alpha",path:"/repo",
          vcs:{kind:"git",refKind:"branch",capabilities:{fileStatus:true,isolation:"worktree",merge:true}}}]}));
        emit(roster.replace('"lastSeq":0','"lastSeq":0,"projectId":"alpha","worktreeId":"tree"'));
        emit(JSON.stringify({type:"session.commands",sessionId:"fixture",commands:[
          {name:"review",source:"kax"},{name:"diff",source:"kax"},{name:"share",source:"kax"},
        ]}));
      }}><Text>Tree</Text></Button>
      <Button testID="diff-clean" onPress={()=>status([])}><Text>Clean</Text></Button>
      <Button testID="diff-files" onPress={()=>status([{status:"modified",path:"docs/user-guide.md"},
        {status:"added",path:"src/session.ts"},{status:"conflicted",path:"src/index.ts"}])}><Text>Files</Text></Button>
      <Button testID="diff-removed" onPress={()=>emit(roster)}><Text>Detach</Text></Button>
      <Button testID="shared-context" onPress={()=>{
        store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
        store.shared.workspaces.set([{workspaceId:"studio", name:"North", role:"owner",
          createdAt:"2026-01-01T12:00:00Z",trustMode:"trusted",projects:[]}]);
        store.shared.selected.set("studio");
      }}><Text>Workspace</Text></Button>
      <Button testID="future-mode" onPress={()=>{
        store.connectionState.set("connected");
        emit(roster.replace('"codex"','"gemini"').replace('"lastSeq":0','"lastSeq":0,"permissionMode":"future"'));
      }}><Text>Mode</Text></Button>
    </View>
    <View class="flex-1 flex-row">
      {sidebar()?<View class="w-[300px]"><Sidebar store={store}/></View>:null}
      <SessionColumn store={store}/>
    </View>
    <WorkspaceDialogHost store={store}/>
  </View>;
});

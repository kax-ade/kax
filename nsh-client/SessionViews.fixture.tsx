import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { SessionColumn } from "./src/components/SessionColumn";
import type { KaxClient } from "kax-native";

mount(() => {
  let emit!: (raw:string) => void;
  const store = createKaxStore({
    onEvent(fn:typeof emit) {emit=fn;},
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
      <Button testID="diff-demo" onPress={()=>{
        store.connectionState.set("connected");
        emit(JSON.stringify({type:"project.list.result",projects:[{projectId:"alpha",name:"Alpha",path:"/repo",
          vcs:{capabilities:{fileStatus:true}}}]}));
        emit(roster.replace('"lastSeq":0','"lastSeq":0,"projectId":"alpha","worktreeId":"tree"'));
      }}><Text>Tree</Text></Button>
      <Button testID="diff-clean" onPress={()=>status([])}><Text>Clean</Text></Button>
      <Button testID="diff-files" onPress={()=>status([{status:"modified",path:"docs/user-guide.md"},
        {status:"added",path:"src/session.ts"},{status:"conflicted",path:"src/index.ts"}])}><Text>Files</Text></Button>
      <Button testID="diff-removed" onPress={()=>emit(roster)}><Text>Detach</Text></Button>
    </View>
    <SessionColumn store={store}/>
  </View>;
});

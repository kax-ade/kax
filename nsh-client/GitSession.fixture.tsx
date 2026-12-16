import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { SummaryCard } from "./src/components/summary/SummaryCard";

mount(()=>{
  const sent=signal<string[]>([]);
  let emit!:(raw:string)=>void;
  let seq=0;
  let late=()=>{};
  const store=createKaxStore({onEvent:()=>{}} as unknown as KaxClient,{
    onEvent:(listen:typeof emit)=>{emit=listen;},
    vcsStatus:async()=>JSON.stringify({available:true,files:[]}),
    listDir:async()=>JSON.stringify({entries:[]}),
    attachSession:()=>{},
    vcsSummary(sessionId:string){
      const requestId="summary-"+(++seq);
      const reply=(sourceMachineId:string,branch:string)=>emit(JSON.stringify({
        type:"vcs.summary.result",sourceMachineId,requestId,sessionId,
        repo:{branch,root:"/repo",repoName:"repo",isWorktree:false,commits:[],sessionCommitsComplete:true,
          sessionCommits:[{sha:"a".repeat(40),shortSha:"aaaaaaa",subject:"Commit row",author:"Ada",at:"2026-08-01T00:00:00Z"}],
          changes:[{path:"src/foo.ts",status:"modified",added:7,removed:3}]},
      }));
      if(sessionId==="old") late=()=>reply("worker","old branch");
      else setTimeout(()=>{reply("other","wrong machine");reply("worker","current branch");},10);
      return requestId;
    },
    async vcsDiff(sessionId:string,target:string){
      sent.update(prev=>[...prev,target]);
      return JSON.stringify({type:"vcs.diff.result",requestId:"diff-1",sessionId,target,files:[{path:"src/foo.ts",status:"modified",patch:"patch "+target}]});
    },
  } as unknown as RelayFleetClient);
  const id="kax.git-panel";
  store.settings.set({...store.settings(),installedPlugins:[id],remoteFeaturesExperiment:true});
  store.relayState.set("connected");
  store.remoteMachines.set([{machineId:"worker",name:"Worker",online:true,capabilities:[]}]);
  emit(JSON.stringify({type:"project.list.result",sourceMachineId:"worker",projects:[{projectId:"p",machineId:"worker",name:"Test",path:"/repo"}]}));
  emit(JSON.stringify({type:"session.list.result",sourceMachineId:"worker",sessions:["old","current"].map(sessionId=>({
    sessionId,machineId:"worker",vendor:"codex",cwd:"/repo",state:"alive",lastSeq:0}))}));
  store.machinePlugins.set({worker:[{enabled:true,manifest:{id,name:"Git",version:"1",contributions:[{
    kind:"panelSection",id:id+".summary",title:"Checkout",panel:"summary",sizeHint:"full",
  }]}}]});
  store.selectedSessionId.set("old");
  store.draftMode.set(false);
  const tab=()=>store.activeReferenceTab();
  return <View class="flex-1 bg-background flex-row">
    <View class="flex-1 p-2 gap-2">
      <Button testID="switch" onPress={()=>store.selectedSessionId.set("current")}><Text>Switch</Text></Button>
      <Button testID="late" onPress={()=>late()}><Text>Late</Text></Button>
      <Button testID="refresh" onPress={()=>store.refreshDiffTab(tab()?.id??"")}><Text>Refresh</Text></Button>
      <Text>{sent().join("|")}</Text>
      <Text>{JSON.stringify(tab())}</Text>
    </View>
    <SummaryCard store={store}/>
  </View>;
});

import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { ReferenceColumn } from "./src/components/ReferenceColumn";
import { SummaryCard } from "./src/components/summary/SummaryCard";

mount(()=>{
  const sent=signal<string[]>([]);
  let emit!:(raw:string)=>void;
  let seq=0;
  let late=()=>{};
  let moved=false;
  const store=createKaxStore({onEvent:()=>{}} as unknown as KaxClient,{
    onEvent:(listen:typeof emit)=>{emit=listen;},
    vcsStatus:async()=>JSON.stringify({available:true,files:[]}),
    listDir:async()=>JSON.stringify({entries:[]}),
    attachSession:()=>{},
    sectionCall(origin:string){
      const {pluginId,contributionId,instanceId,method,params,context}=JSON.parse(origin);
      if(pluginId!=="kax.github" || contributionId!=="kax.github.reviews" || method!=="reviewRequests" ||
        params.point!=="kax.git-panel.reviewRequests" || context.machineId!=="worker" || context.sessionId!=="current")throw Error();
      const requestId="forge-"+(++seq);
      const answer=(sourceMachineId:string,title:string)=>emit(JSON.stringify({type:"plugin.result",requestId,pluginId,
        contributionId,instanceId,context,sourceMachineId,result:{ok:true,value:{applies:true,forge:"github",
          requests:[{number:32,title,url:"https://github.com/org/app/pull/32",project:"org/app",provenance:{observedOnRemote:true}}],
          issues:{issues:[{number:4,title:"Broker issue",url:"https://github.com/org/app/issues/4",state:"OPEN"}]}}}}));
      setTimeout(()=>{answer("other","Wrong forge");answer("worker","Broker review");},10);
      return requestId;
    },
    vcsRemote(sessionId:string){
      const requestId="remote-"+(++seq);
      setTimeout(()=>emit(JSON.stringify({sourceMachineId:"worker",type:"vcs.remote.result",requestId,sessionId,
        github:{owner:"org",repo:"app"},prs:[{number:32,title:"Review search",url:"https://github.com/org/app/pull/32"}],
        issues:[{number:7,title:"Refresh problem",url:"https://github.com/org/app/issues/7",state:"OPEN"}],
      })),10);
      return requestId;
    },
    gitHistory(machineId:string,sessionId:string,before?:string){
      const requestId="history-"+(++seq);
      setTimeout(()=>emit(JSON.stringify({sourceMachineId:"worker",type:"session.history.result",requestId,machineId,sessionId,
        hasMore:true,cursor:"next",events:before?[{seq:1,ts:"2026-08-01T00:00:00Z",event:{kind:"pr",data:{
          number:32,repository:"org/app",url:"https://github.com/org/app/pull/32",
        }}},{seq:2,ts:"2026-08-01T00:00:01Z",event:{kind:"tool_call",data:{toolCallId:"open",input:{command:"gh pr create --fill"}}}}]:
          [{seq:3,ts:"2026-08-01T00:00:02Z",event:{kind:"tool_result",data:{toolCallId:"open",output:"https://github.com/org/app/pull/47",exitCode:0}}}],
      })),10);
      return requestId;
    },
    vcsSummary(sessionId:string){
      const requestId="summary-"+(++seq);
      const reply=(sourceMachineId:string,branch:string)=>emit(JSON.stringify({
        type:"vcs.summary.result",sourceMachineId,requestId,sessionId,
        repo:{branch,comparisonRefs:["HEAD","refs/heads/main","refs/heads/secondary"],comparisonBase:"refs/heads/main",root:"/repo",repoName:"repo",isWorktree:false,commits:[],sessionCommitsComplete:true,
          sessionCommits:[{sha:"a".repeat(40),shortSha:"aaaaaaa",subject:"Commit row",author:"Ada",at:"2026-08-01T00:00:00Z"}],
          changes:[{path:"src/foo.ts",status:"modified",added:7,removed:3}]},
      }));
      if(sessionId==="old" || moved) late=()=>reply("worker","old branch");
      else setTimeout(()=>{reply("other","wrong machine");reply("worker","current branch");},10);
      return requestId;
    },
    async vcsDiff(sessionId:string,target:string){
      sent.update(prev=>[...prev,target]);
      if(target==="unstaged:") await new Promise<void>(resolve=>{late=resolve;});
      if(target.startsWith("commit:") && store.activeReferenceTab()?.kind==="review")
        return JSON.stringify({type:"vcs.diff.result",requestId:"review",sessionId,target,truncated:true,
          files:[{path:"saved.ts",status:"added",patch:"@@ -0,0 +1 @@\n+saved line\n",added:1}]});
      if(target.endsWith(":")) return JSON.stringify({type:"vcs.diff.result",requestId:"review",sessionId,target,
        files:[{path:"file.ts",status:"modified",patch:"@@ -1 +1 @@\n-old\n+"+target+"workspace\n",added:1,removed:1}]});
      if(target.startsWith("branch:")) return JSON.stringify({type:"vcs.diff.result",requestId:"review",sessionId,target,
        files:[{path:"compare.ts",status:"modified",patch:"@@ -1 +1 @@\n-old\n+"+target+"\n",added:1,removed:1}]});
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
  function broker(){
    const base={engines:{kax:">=0.2.25"},permissions:["panel"],version:"1.0.0"};
    store.settings.update(s=>({...s,installedPlugins:[id,"kax.github"]}));
    store.machinePlugins.set({worker:[{enabled:true,manifest:{...base,id,name:"Git",contributions:[
      {kind:"panelSection",id:id+".summary",title:"Checkout",panel:"summary",sizeHint:"full",entry:"frame/git.html",scope:{min:"session",max:"session"}},
      {kind:"extensionPoint",id:id+".reviewRequests",mode:"collection",version:"1.0.0"}]}},
      {enabled:true,manifest:{...base,id:"kax.github",name:"GitHub",contributions:[
        {kind:"service",id:"kax.github.service",name:"GitHub",runtime:"daemon",scope:{min:"session",max:"session"},methods:[{name:"reviewRequests",access:"read"}]},
        {kind:"extension",id:"kax.github.reviews",target:id+".reviewRequests",version:"^1.0.0",handler:"reviewRequests"}]}}]});
  }
  const tab=()=>store.activeReferenceTab();
  return <Window id="git" defaultSize={{width:850,height:860}}><View class="flex-1 bg-background flex-row">
    <View class="flex-1 p-2 gap-2">
      <Button testID="review" onPress={()=>store.openReview({kind:"last"})}><Text>Review</Text></Button>
      <Button testID="move-checkout" onPress={()=>{
        moved=true;
        emit(JSON.stringify({type:"session.list.result",sourceMachineId:"worker",sessions:[
          {sessionId:"current",machineId:"worker",vendor:"codex",cwd:"/repo/sub",state:"alive",lastSeq:0}]}));
      }}><Text>Change directory</Text></Button>
      <Button testID="previous-chat" onPress={()=>store.selectedSessionId.set("old")}><Text>Previous</Text></Button>
      <Button testID="switch" onPress={()=>store.selectedSessionId.set("current")}><Text>Switch</Text></Button>
      <Button testID="broker" onPress={broker}><Text>Broker</Text></Button>
      <Button testID="disable-forge" onPress={()=>store.settings.update(s=>({...s,disabledAppPlugins:["kax.github"]}))}><Text>Disable forge</Text></Button>
      <Button testID="late" onPress={()=>late()}><Text>Late</Text></Button>
      <Button testID="refresh" onPress={()=>store.refreshDiffTab(tab()?.id??"")}><Text>Refresh</Text></Button>
      <Text>{sent().join("|")}</Text>
      <Text>{JSON.stringify(tab())}</Text>
    </View>
    {tab()?.kind==="review"?<ReferenceColumn store={store}/>:store.settings().summaryCard.wide?<View class="w-[288px]"><SummaryCard store={store} onClose={()=>store.setSummaryOpen("wide",false)}/></View>:null}
  </View></Window>;
});

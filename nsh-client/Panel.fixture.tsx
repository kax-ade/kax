import { McpPanel } from "./src/components/McpPanel";
import { LoopSection } from "./src/components/summary/LoopSection";
import { AgentRows } from "./src/components/summary/AgentRows";
import { computed, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { SummaryCard } from "./src/components/summary/SummaryCard";

mount(()=>{
  const store=createKaxStore();
  const shown=computed(()=>store.settings().summaryCard.wide);
  const id="kax.git-panel";
  const roster=(mode:string)=>[{enabled:mode!=="disabled",blocked:mode==="blocked"?["policy"]:[],manifest:{
    id,name:"Git",version:"1",contributions:[{kind:"panelSection",id:id+".summary",title:"Checkout",
      panel:"summary",sizeHint:mode==="full"?"full":"compact",icon:{glyph:mode==="fallback"?"bogus":"library",tone:"violet"}}],
  }}];
  store.settings.update(s=>({...s,installedPlugins:[id]}));
  store.machinePlugins.set({local:roster("full")});
  const action=signal("");
  const relay=signal("");
  const selected=signal("");
  const plugin={enabled:true,manifest:{id:"example.tasks",name:"Tasks",version:"1.0.0",permissions:["panel","data:sessions"],
    contributions:[{kind:"panelSection",panel:"summary",sizeHint:"compact",id:"example.tasks.info",title:"Build reports",
      scope:{min:"session",max:"session"},entry:"frame/tasks.html"}]}};
  const fixture={...store,
    sectionHost:()=>({origin:"local" as const,machineId:relay()||"local",context:"scope",writable:false,sessionId:"fixture",workspacePath:"/repo"}),
    sectionSessions:()=>[{sessionId:"fixture",machineId:"local",origin:"local" as const,cwd:"/repo",name:"Read report",
      startedAt:"2026-09-03T00:00:00Z",vendor:"codex",status:"running",lastSeq:0}],
    sectionDocument:async()=>`<script>addEventListener("message",e=>{
      if(e.data?.type!=="kax-plugin-bridge.init")return;
      const p=e.ports[0];
      function show(label){p.postMessage({...e.data,type:"kax-plugin-bridge.call",nonce:String(Date.now()),ts:Date.now(),
        method:"kax-plugin-bridge.panel.render",params:{version:1,blocks:[{kind:"section",id:"build",title:"Build status",
          rows:[{id:"one",text:label,action:{id:"refresh"}}]}]}})}
      p.onmessage=m=>{
        if(m.data.type==="kax-plugin-bridge.panel.action")show("Updated report");
        if(m.data.nonce==="chat")show(m.data.result?.name??"No chat data");
      };
      p.postMessage({...e.data,type:"kax-plugin-bridge.call",nonce:"chat",ts:Date.now(),
        method:"plugin.data.sessions.summary",params:{sessionId:e.data.sessionId}});
    })</script>`,
    gitSummaryTarget:()=>selected()||null,
    async readGitSummary(){
      const sessionId=selected();
      return {type:"vcs.summary.result" as const,requestId:"test",sessionId,repo:{
        branch:"topic/coverage",repoName:"repo",root:"/repo",isWorktree:true,mainRoot:"/main",
        upstream:"origin/topic",ahead:2,behind:1,commits:[],sessionCommitsComplete:false,
        sessionCommits:[{sha:"a".repeat(40),shortSha:"aaaaaaa",subject:"Fix search",author:"Ada",at:"2026-08-01T00:00:00Z"}],
        changes:[{path:"src/foo.ts",status:"modified" as const,added:7,removed:3},
          {path:"logo.png",status:"modified" as const,binary:true}],
      }};
    },
    openGitCommit(sha:string){action.set("Commit "+sha);},
    activeOrigin:()=>relay()?"relay" as const:"local" as const,
    activeMachineId:()=>relay() || "local",
    refreshGitStatus(){action.set("Refreshed");},
    openDiffInReference(file:string|null){action.set(file??"All files");},
  };
  store.gitStatus.set({isRepo:true,branch:"feature/summary",files:[],error:null});
  return <Window id="summary" defaultSize={{width:780,height:660}}><View class="flex-1 bg-background flex-row">
    <View class="p-4 gap-2">
      {["disabled","blocked","compact","full","fallback"].map(mode=><Button testID={mode}
        onPress={()=>store.machinePlugins.set({local:roster(mode),east:roster("full")})}>
        <Text class="text-foreground">{mode}</Text>
      </Button>)}
      <Button testID="extra" onPress={()=>{
        store.settings.update(s=>({...s,installedPlugins:[id,plugin.manifest.id]}));
        store.machinePlugins.set({local:[plugin,...roster("full")]});
      }}><Text>Reports</Text></Button>
      <Button testID="off" onPress={()=>store.settings.update(s=>({...s,disabledAppPlugins:[id]}))}><Text>Off</Text></Button>
      <Button testID="relay" onPress={()=>relay.set("east")}><Text class="text-foreground">East</Text></Button>
      <Button testID="collision" onPress={()=>relay.set("local")}><Text class="text-foreground">Collision</Text></Button>
      <Button testID="missing" onPress={()=>store.settings.update(s=>({...s,installedPlugins:undefined}))}><Text class="text-foreground">Missing</Text></Button>
      <Button testID="dirty" onPress={()=>store.gitStatus.set({...store.gitStatus(),files:[{
        path:"nested/file.ts",code:"M",staged:false,unstaged:true,untracked:false,
      }]})}><Text class="text-foreground">Edit</Text></Button>
      <Button testID="session" onPress={()=>selected.set("work")}><Text class="text-foreground">Attach</Text></Button>
      <Button testID="zh" onPress={()=>store.settings.update(s=>({...s,locale:"zh-CN"}))}><Text>Chinese</Text></Button>
      <Button testID="ja" onPress={()=>store.settings.set({...store.settings(),locale:"ja"})}>
        <Text class="text-foreground">Japanese</Text>
      </Button>
      <Text class="text-foreground">{action()}</Text>
    </View>
    {shown()?<View class="w-[288px]"><SummaryCard store={fixture} onClose={()=>store.setSummaryOpen("wide",false)}/></View>:null}
    <View class="flex-1">
      <LoopSection store={store} row={{source:"vendor",mode:"interval",everySeconds:60,fires:1,status:"active",prompt:"Check"}}/>
      <AgentRows store={store} rows={[{key:"worker",status:"done",name:"Worker",tokens:3}]}/>
      <McpPanel store={store}/>
    </View>
  </View></Window>;
});

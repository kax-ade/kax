import {mount,signal,Text,View} from "nsh";
import {Button} from "nsh/base";
import {ReplyMarkdown} from "./src/components/transcript/ReplyMarkdown";
import {createKaxStore} from "./src/store";
import type { RelayFleetClient } from "kax-native";

mount(()=>{
  const calls=signal<string[]>([]);
  let emit:(v:string)=>void;
  const relay={onEvent:(cb:(raw:string)=>void)=>{emit=cb;},
    githubPreview(machine:string,id:string,url:string){
      calls.update(prev=>[...prev,url]);
      const reply={type:"plugin.result",sourceMachineId:machine,context:{machineId:machine,sessionId:id},
        pluginId:"kax.github",contributionId:"kax.github.service",requestId:"r"};
      setTimeout(()=>emit(JSON.stringify({...reply,sourceMachineId:"other",result:{title:"Wrong machine"}})),10);
      setTimeout(()=>emit(JSON.stringify({...reply,result:{title:"Restore sidebar previews",state:"merged",
        author:"Sam",summary:"Adds previews for issues and pull requests."}})),150);
      return "r";
    }};
  const store=createKaxStore(undefined,relay as unknown as RelayFleetClient);
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  store.relayState.set("connected");
  store.remoteMachines.set([{machineId:"m",name:"West",capabilities:[],online:true}]);
  store.activeSession=()=>({sessionId:"s",machineId:"m",origin:"relay",lastSeq:1,vendor:"codex",cwd:"/repo"});
  const load=()=>store.machinePlugins.set({m:[{enabled:true,manifest:{id:"kax.github",name:"GitHub",version:"1",
    contributions:[{kind:"service",id:"kax.github.service",methods:[{name:"linkPreview",access:"read"}]}]}}]});
  store.openLinkInReference=url=>{calls.update(prev=>[...prev,"open:"+url]);};
  store.checkFile=async(origin,_context,machine,path)=>origin==="relay" && machine==="m" && path==="/repo/src/confirmed.ts";
  store.openFileInReference=async(path,line,origin,machine)=>{calls.update(prev=>[...prev,[origin,machine,path,line].join(":")]);};
  return <View class="flex-1 p-8 bg-background">
    <ReplyMarkdown store={store} text="See [the pull request](https://github.com/team/project/pull/42?tab=x#details) for the changes."/>
    <ReplyMarkdown store={store} text="[https://example.org](https://github.com/team/project/issues/1)"/>
    <ReplyMarkdown store={store} text="[**README.md**](docs/actual.ts#L42) and [demo.ts](src/demo.ts)"/>
    <Button testID="load" onPress={load}><Text>Load GitHub</Text></Button>
    <ReplyMarkdown store={store} text="See src/confirmed.ts:42 and src/missing.ts."/>
    <View class="mt-64">{calls().map(url=><Text class="text-xs text-muted-foreground">{url}</Text>)}</View>
  </View>;
});

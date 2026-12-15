import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { SummaryCard } from "./src/components/summary/SummaryCard";

mount(()=>{
  const store=createKaxStore();
  const id="kax.git-panel";
  const roster=(mode:string)=>[{enabled:mode!=="disabled",blocked:mode==="blocked"?["policy"]:[],manifest:{
    id,name:"Git",version:"1",contributions:[{kind:"panelSection",id:id+".summary",title:"Checkout",
      panel:"summary",sizeHint:mode==="full"?"full":"compact",icon:{glyph:mode==="fallback"?"bogus":"library",tone:"violet"}}],
  }}];
  store.settings.update(s=>({...s,installedPlugins:[id]}));
  store.machinePlugins.set({local:roster("full")});
  const action=signal("");
  const relay=signal("");
  const fixture={...store,
    activeOrigin:()=>relay()?"relay" as const:"local" as const,
    activeMachineId:()=>relay() || "local",
    refreshGitStatus(){action.set("Refreshed");},
    openDiffInReference(file:string|null){action.set(file??"All files");},
  };
  store.gitStatus.set({isRepo:true,branch:"feature/summary",files:[],error:null});
  return <View class="flex-1 bg-background flex-row">
    <View class="p-4 gap-2">
      {["disabled","blocked","compact","full","fallback"].map(mode=><Button testID={mode}
        onPress={()=>store.machinePlugins.set({local:roster(mode),east:roster("full")})}>
        <Text class="text-foreground">{mode}</Text>
      </Button>)}
      <Button testID="off" onPress={()=>store.settings.update(s=>({...s,disabledAppPlugins:[id]}))}><Text>Off</Text></Button>
      <Button testID="relay" onPress={()=>relay.set("east")}><Text class="text-foreground">East</Text></Button>
      <Button testID="collision" onPress={()=>relay.set("local")}><Text class="text-foreground">Collision</Text></Button>
      <Button testID="missing" onPress={()=>store.settings.update(s=>({...s,installedPlugins:undefined}))}><Text class="text-foreground">Missing</Text></Button>
      <Button testID="dirty" onPress={()=>store.gitStatus.set({...store.gitStatus(),files:[{
        path:"nested/file.ts",code:"M",staged:false,unstaged:true,untracked:false,
      }]})}><Text class="text-foreground">Edit</Text></Button>
      <Button testID="ja" onPress={()=>store.settings.set({...store.settings(),locale:"ja"})}>
        <Text class="text-foreground">Japanese</Text>
      </Button>
      <Text class="text-foreground">{action()}</Text>
    </View>
    <SummaryCard store={fixture}/>
  </View>;
});

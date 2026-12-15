import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { SummaryCard } from "./src/components/summary/SummaryCard";

mount(()=>{
  const store=createKaxStore();
  const action=signal("");
  const fixture={...store,
    refreshGitStatus(){action.set("Refreshed");},
    openDiffInReference(file:string|null){action.set(file??"All files");},
  };
  store.gitStatus.set({isRepo:true,branch:"feature/summary",files:[],error:null});
  return <View class="flex-1 bg-background flex-row">
    <View class="p-4 gap-2">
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

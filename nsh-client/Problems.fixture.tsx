import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createSettingsStore } from "./src/settings";
import { WorkbenchProblems } from "./src/components/WorkbenchProblems";

mount(()=>{
  const saves=signal("No saved settings");
  let fail=true;
  const store=createSettingsStore(undefined,async data=>{
    const name=JSON.parse(data).localDisplayName;
    if (name==="Earlier") await new Promise<void>(resolve=>setTimeout(resolve,160));
    if(fail) throw Error("Storage full");
    saves.set(name);
  });
  return <View class="flex-1 bg-background">
    <Button testID="start" onPress={()=>void store.load(async()=>null)}><Text>Start</Text></Button>
    <Button testID="read" onPress={()=>void store.load(async()=>{
      store.update({localDisplayName:"Early edit"});
      throw Error("Storage locked");
    })}><Text>Read</Text></Button>
    <Button testID="change" onPress={()=>store.update({localDisplayName:"Desk"})}><Text>Change</Text></Button>
    <Button testID="recover" onPress={()=>{fail=false;}}><Text>Recover</Text></Button>
    <Button testID="burst" onPress={()=>{
      store.update({localDisplayName:"Earlier"});
      store.update({localDisplayName:"Latest"});
    }}><Text>Rapid changes</Text></Button>
    <Text>{saves()}</Text>
    <WorkbenchProblems problems={store.problems}/>
  </View>;
});

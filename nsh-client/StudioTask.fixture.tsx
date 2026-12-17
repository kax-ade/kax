import { Button } from "nsh/base";
import { mount, signal, Text, View } from "nsh";
import { StudioTask } from "./src/components/StudioTask";
import type { KaxStore } from "./src/store";

mount(()=>{
  const result=signal("");
  const opted=signal<boolean|null>(null);
  const store={
    settings:()=>({pluginConfirmationsOff:opted()===true,locale:"en"}),
    studioChats:()=>[{sessionId:"example",name:"Game layout",state:"dead"}],
    machineDisplayName:()=>"Laptop",studioName:()=>"UI Studio",
  } as unknown as KaxStore;
  const tab={kind:"studio",origin:"relay",title:"Studio",id:"studio",machineId:"laptop",
    root:"/games/mountain",projectKey:"mountain",version:"1"} as const;
  return <View class="flex-1 bg-background">{opted()===null?<View>
    <Button testID="opt-in" onPress={()=>opted.set(true)}><Text>Opt in</Text></Button>
    <Button testID="default" onPress={()=>opted.set(false)}><Text>Default</Text></Button>
  </View>:result()?<Text>{result()}</Text>:
    <StudioTask store={store} tab={tab} text="Check the HUD margins against the reference layout."
      finish={id=>result.set(id || "Cancelled")}/>}</View>;
});

import { mount, signal, Text, View } from "nsh";
import { StudioTask } from "./src/components/StudioTask";
import type { KaxStore } from "./src/store";

mount(()=>{
  const result=signal("");
  const store={
    studioChats:()=>[{sessionId:"example",name:"Game layout",state:"dead"}],
    machineDisplayName:()=>"Laptop",studioName:()=>"UI Studio",
  } as unknown as KaxStore;
  const tab={kind:"studio",origin:"relay",title:"Studio",id:"studio",machineId:"laptop",
    root:"/games/mountain",projectKey:"mountain",version:"1"} as const;
  return <View class="flex-1 bg-background">{result()?<Text>{result()}</Text>:
    <StudioTask store={store} tab={tab} text="Check the HUD margins against the reference layout."
      finish={id=>result.set(id || "Cancelled")}/>}</View>;
});

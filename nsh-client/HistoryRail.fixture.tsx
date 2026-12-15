import { mount, signal, Text, View } from "nsh";
import { RoundNav } from "./src/components/transcript/RoundNav";

mount(()=>{
  const rounds=Array.from({length:40},(_,index)=>({id:"turn-"+index,index,label:"Turn "+index,ts:"",hasError:false}));
  const visible=signal(new Set([19,20]));
  return <View class="flex-1 flex-row bg-background">
    <RoundNav chat="fixture" rounds={()=>rounds} running={()=>false} visibleRounds={visible}
      onSelectRound={index=>visible.set(new Set([index]))} onWheel={()=>{}}/>
    <Text class="text-foreground">{"Selected "+[...visible()].join(",")}</Text>
  </View>;
});

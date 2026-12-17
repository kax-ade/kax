import { keymap, mount, signal, Text, View } from "nsh";
import { RoundNav } from "./src/components/transcript/RoundNav";

mount(()=>{
  const rounds=signal(Array.from({length:40},(_,index)=>({id:"turn-"+index,index,label:"Turn "+index,ts:"",hasError:false,
    prompt:"Question "+index,answer:"Answer "+index})));
  keymap.bind("f6",()=>rounds.update(rows=>rows.map(row=>({...row,answer:row.answer+" updated"}))));
  const visible=signal(new Set([19,20]));
  return <View class="flex-1 flex-row bg-background">
    <RoundNav chat="fixture" rounds={rounds} running={()=>false} visibleRounds={visible}
      onSelectRound={index=>visible.set(new Set([index]))} onWheel={()=>{}}/>
    <View testID="outside-preview" class="absolute top-2 right-2 w-10 h-10 bg-card"/>
    <Text class="self-start text-foreground">{"Selected "+[...visible()].join(",")}</Text>
  </View>;
});

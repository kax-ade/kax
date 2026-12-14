import { mount, View } from "nsh";
import { Window } from "nsh/desktop";
import { createKaxStore } from "./src/store";
import { SettingsModal } from "./src/components/SettingsModal";

mount(()=>{
  const store=createKaxStore();
  store.openSettings("about");
  let reads=0;
  const fixture={...store,diagnosticsSnapshot:async()=>{
    if (++reads>1) throw Error("test failure");
    return new Promise<string>(resolve=>setTimeout(()=>resolve(JSON.stringify({
      home:"/home/person",lines:["ready /home/person/repo token=secret"],
    })),60));
  }};
  return <Window id="diagnostics" defaultSize={{width:1060,height:820}}>
    <View class="flex-1 bg-background">
      <SettingsModal store={fixture}/>
    </View>
  </Window>;
});

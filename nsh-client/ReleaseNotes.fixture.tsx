import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { LaunchNotes } from "./src/components/ReleaseNotes";
import { SettingsModal } from "./src/components/SettingsModal";

mount(()=>{
  const store=createKaxStore();
  store.openSettings("about");
  const saved=signal("");
  let reads=0;
  store.settingsLoaded.set(true);
  const fixture={...store,officialRelay:()=>"",
    changelog:async()=>{
      if (++reads===2) throw Error();
      return "## [2.0.0] — 2026-02-02\nNew\n## [1.0.0] — 2026-01-01\nOld";
    }};
  return <Window id="notes" defaultSize={{width:1060,height:820}}>
    <View class="flex-1 bg-background">
      <Button testID="reopen" onPress={()=>store.openSettings("about")}><Text>Settings</Text></Button>
      <Text>{"Saved: "+saved()}</Text>
      <SettingsModal store={fixture}/>
      <LaunchNotes store={fixture} version="2.0.0" storage={{
        getItem:async()=>"1.0.0",setItem:async(_,v)=>{saved.update(prev=>prev+v);},
      }}/>
    </View>
  </Window>;
});

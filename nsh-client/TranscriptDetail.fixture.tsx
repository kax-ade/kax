import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { SessionColumn } from "./src/components/SessionColumn";
import { SettingsModal } from "./src/components/SettingsModal";

mount(()=>{
  let receive!:(raw:string)=>void;
  const store=createKaxStore({onEvent(fn:typeof receive){receive=fn;}} as unknown as KaxClient);
  const fixture:typeof store={...store,updateSettings(patch){
    store.settings.update(p=>({...p,...patch}));
    return store.settings();
  }};
  const sessionId="detail";
  receive(JSON.stringify({type:"session.list.result",sessions:[{sessionId,name:"Build report",vendor:"codex",
    state:"alive",lastSeq:0,machineId:"local",cwd:"/repo"}]}));
  store.selectedSessionId.set(sessionId);
  let seq=0;
  function push(kind:string,data:object) {
    receive(JSON.stringify({type:"session.event",sessionId,seq:++seq,event:{kind,data}}));
  }
  push("user_message",{text:"Check the build",fullText:"Use pnpm.\nCheck the build",injected:[{kind:"instructions",chars:10}]});
  push("state_update",{state:"running"});
  push("status",{phase:"running",reason:"Terminal disconnected"});
  push("transcript_line",{text:"build diagnostic",parsed:{code:24}});
  push("assistant_text",{text:"The build finished."});
  push("state_update",{state:"idle"});
  return <View class="flex-1 bg-background">
    <Button testID="open-detail" onPress={()=>store.openSettings("appearance")}><Text class="text-foreground">Appearance</Text></Button>
    <Button testID="report-more" onPress={()=>push("assistant_text",{delta:" More."})}><Text>Continue</Text></Button>
    <Button testID="report-next" onPress={()=>push("user_message",{text:"Next",fullText:"Private instructions. Next"})}><Text>Next turn</Text></Button>
    <Button testID="report-tool" onPress={()=>push("tool_call",{toolCallId:"read",name:"Read",input:{path:"report"}})}><Text>Read</Text></Button>
    <Button testID="report-switch" onPress={()=>store.selectedSessionId.set("empty")}><Text>Switch</Text></Button>
    <SessionColumn store={fixture}/>
    <SettingsModal store={fixture}/>
  </View>;
});

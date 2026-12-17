import { keymap, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { ImageStrip } from "./src/components/transcript/ToolImages";

mount(()=>{
  const sent=signal("No requests");
  let emit!:(raw:string)=>void;
  let remote!:(raw:string)=>void;
  const relay=signal(false);
  let count=0;
  let failReveal=false;
  const store=createKaxStore({
    onEvent(f:typeof emit){emit=f;},
    readFile:async()=>JSON.stringify({content:pixel}),
    openNative(machineId:string,sessionId:string,path:string,action:string,allow:boolean) {
      const requestId="file"+(++count);
      sent.set([machineId,sessionId,path,action,String(allow)].join("|"));
      const response={type:"fs.openNative.result",machineId,path,requestId};
      const error=action==="reveal" && failReveal?{error:"Explorer refused the file"}:action==="open" && !allow?{error:"Confirm",errorDetail:{code:"EACCES",message:"Confirm",denied:"executable"}}:{};
      setTimeout(()=>emit(JSON.stringify({...response,machineId:"other",error:"Wrong machine"})),1);
      setTimeout(()=>emit(JSON.stringify({...response,...error})),35);
      return requestId;
    },
  } as unknown as KaxClient,{onEvent:(f:typeof remote)=>{remote=f;},readFile:async()=>JSON.stringify({content:pixel})} as unknown as RelayFleetClient);
  const pixel="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  keymap.bind("f6",()=>{failReveal=true;},{when:"always",forFocus:true});
  keymap.bind("f7",()=>store.settings.update(s=>({...s,locale:"ja"})),{when:"always",forFocus:true});
  store.connectionState.set("connected");
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  store.relayState.set("connected");
  store.remoteMachines.set([{machineId:"worker",name:"Worker",online:true,capabilities:[]}]);
  remote(JSON.stringify({type:"session.list.result",sourceMachineId:"worker",sessions:[
    {sessionId:"remote",machineId:"worker",vendor:"codex",cwd:"/work",state:"alive",lastSeq:0}]}));
  store.daemonInfo.set({machineId:"desk"});
  store.selectedSessionId.set("chat");
  store.draftMode.set(false);
  emit(JSON.stringify({type:"session.list.result",sessions:["chat","other"].map(sessionId=>({
    sessionId,machineId:"desk",vendor:"codex",cwd:"/work",state:"alive",lastSeq:0}))}));
  keymap.bind("f9",()=>setTimeout(()=>store.connectionState.set("disconnected"),250),{when:"always",forFocus:true});
  keymap.bind("f8",()=>setTimeout(()=>store.selectedSessionId.set("other"),250),{when:"always",forFocus:true});
  return <View class="flex-1 gap-3 bg-background p-3">
    <Text class="text-foreground">{sent()}</Text>
    <Text class="text-foreground">{store.selectedSessionId()+": "+store.composerFiles().length+" attached"}</Text>
    <Button testID="other" onPress={()=>store.selectedSessionId.set("other")}><Text>Other</Text></Button>
    <Button testID="restart" onPress={()=>store.daemonInfo.set({machineId:"desk",pid:9})}><Text>Restart</Text></Button>
    <Button testID="relay" onPress={()=>{store.selectedSessionId.set("remote");relay.set(true);}}><Text>Remote</Text></Button>
    {relay()?<ImageStrip store={store} id="remote" label="Remote gallery" images={[
      {kind:"file",name:"remote.png",key:"remote",path:"remote.png"}]}/>:null}
    <ImageStrip store={store} id="gallery" label="Gallery" images={[
      {kind:"file",name:"sample.png",key:"file",path:"sample.png"},
      {kind:"inline",name:"inline.png",key:"inline",mime:"image/png",base64:pixel}]}/>
  </View>;
});

import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { SessionColumn } from "./src/components/SessionColumn";

mount(()=>{
  let receive!:(raw:string)=>void;
  const store=createKaxStore({onEvent(){}} as unknown as KaxClient,{
    relayUserId:"me", onEvent(fn:typeof receive){receive=fn;}, attachSession(){},
    vcsStatus:async()=>"{}",listDir:async()=>"{}",
  } as unknown as RelayFleetClient);
  store.settings.update(s=>({...s,remoteFeaturesExperiment:true}));
  store.relayState.set("connected");
  const machine={machineId:"a",name:"Alpha",online:true,capabilities:[]};
  store.remoteMachines.set([machine]);
  store.shared.permissions.set({a:"write"});
  function emit(msg:object){receive(JSON.stringify({sourceMachineId:"a",...msg}));}
  emit({type:"project.list.result",projects:[{projectId:"p",machineId:"a",name:"Demo",path:"/repo"}]});
  emit({type:"session.list.result",sessions:[{sessionId:"chat",machineId:"a",state:"alive",vendor:"codex",cwd:"/repo",lastSeq:0}]});
  store.selectSession("chat");
  let seq=0;
  function turn(text:string,extra:object={}) {
    emit({type:"session.event",sessionId:"chat",seq:++seq,event:{kind:"user_message",data:{text,...extra}}});
  }
  turn("From the host keyboard");
  turn("Please inspect the build",{name:"Taylor",userId:"me"});
  turn("I can help",{name:"Dana",userId:"peer"});
  return <View class="flex-1">
    <View class="flex-row gap-3">
      <Button testID="owner" onPress={()=>store.remoteMachines.set([{...machine,ownerName:"Robin",ownerUserId:"owner"}])}><Text>Owner joins</Text></Button>
      <Button testID="automation" onPress={()=>{
        turn("Run checks",{origin:"loop_fire"});
        turn("Keep working",{origin:"goal_continuation"});
        turn("Report build",{origin:"plugin",pluginOrigin:{pluginId:"dev.report",name:"Build report"}});
        turn("Follow up",{origin:"new_automation"});
      }}><Text>Automation</Text></Button>
      <Button testID="long" onPress={()=>turn("**Instructions**\n\n"+Array.from({length:28},(_,i)=>"Line "+(i+1)).join("  \n"))}>
        <Text>Long message</Text>
      </Button>
      <Button testID="wrap" onPress={()=>turn("Please check the branch before continuing. ".repeat(21))}><Text>Wrap</Text></Button>
      <Button testID="result" onPress={()=>turn("Command output\n\n\u0060\u0060\u0060sh\npwd\n\u0060\u0060\u0060",{origin:"reply_command"})}>
        <Text>Command result</Text>
      </Button>
    </View>
    <SessionColumn store={store}/>
  </View>;
});

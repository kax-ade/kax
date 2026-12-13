import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { SessionColumn } from "./src/components/SessionColumn";
import { createKaxStore } from "./src/store";

mount(() => {
  let emit!: (raw:string) => void;
  const last = signal("Idle");
  const store = createKaxStore({
    onEvent(fn:typeof emit) { emit = fn; },
    refresh() { last.set("Checked"); },
    attachSession(id:string) {last.set("Opened "+id);},
    listDir:async()=>"{}",
    vcsStatus:async()=>"{}",
    branchSession() {last.set("Branched"); return "fork";},
    resumeSession() {last.set("Resume requested"); return "resume";},
    takeoverSession(_id:string, kill:boolean) {
      last.set(kill ? "Forced" : "Asked");
      return "stop";
    },
  } as unknown as KaxClient, {onEvent(){}} as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  store.localProjects.set([{machineId:"local",projectId:"p",name:"Repo",path:"/repo"}]);
  store.selectedSessionId.set("chat");
  emit(JSON.stringify({type:"session.list.result",sessions:[{sessionId:"chat",machineId:"local",state:"occupied",
    vendor:"codex",cwd:"/repo",lastSeq:0,occupant:{kind:"process",pid:123,processName:"Writer"}}]}));
  return <View class="flex-1">
    <Button testID="origin" onPress={()=>emit(JSON.stringify({type:"session.list.result",sessions:[
      {sessionId:"chat",machineId:"local",vendor:"codex",cwd:"/repo",state:"alive",lastSeq:0,
        branchedFrom:{sessionId:"original",machineId:"local",title:"Original",vendor:"claude",method:"seeded",truncated:true}},
      {sessionId:"original",machineId:"local",vendor:"claude",cwd:"/repo",state:"dead",lastSeq:0}]}))}>
      <Text>Origin</Text>
    </Button>
    <Button testID="suspend" onPress={()=>emit(JSON.stringify({type:"session.list.result",sessions:[
      {sessionId:"chat",machineId:"local",vendor:"codex",cwd:"/repo",state:"dead",lastSeq:0,
        suspension:{reason:"provider-switched",requestId:"one",targetVendor:"claude",at:"2026-01-01T00:00:00Z"}}]}))}>
      <Text>Suspend</Text>
    </Button>
    <Button testID="refuse" onPress={() => emit(JSON.stringify({type:"session.event",sessionId:"chat",requestId:"stop",
      event:{kind:"error",data:{message:"Failed",takeover:"stopFailed"}}}))}><Text>Refuse</Text></Button>
    <Text>{last()}</Text>
    <SessionColumn store={store} />
  </View>;
});

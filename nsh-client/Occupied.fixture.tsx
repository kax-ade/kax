import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { ComposerCard } from "./src/components/transcript/ComposerCard";
import { BranchDialog } from "./src/components/transcript/BranchDialog";
import { createKaxStore } from "./src/store";

mount(() => {
  let emit!: (raw:string) => void;
  const last = signal("Idle");
  const store = createKaxStore({
    onEvent(fn:typeof emit) { emit = fn; },
    refresh() { last.set("Checked"); },
    branchSession() {last.set("Branched"); return "fork";},
    takeoverSession(_id:string, kill:boolean) {
      last.set(kill ? "Forced" : "Asked");
      return "stop";
    },
  } as unknown as KaxClient, {onEvent(){}} as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  store.selectedSessionId.set("chat");
  emit(JSON.stringify({type:"session.list.result",sessions:[{sessionId:"chat",machineId:"local",state:"occupied",
    vendor:"codex",cwd:"/repo",lastSeq:0,occupant:{kind:"process",pid:123,processName:"Writer"}}]}));
  return <View class="flex-1">
    <Button testID="refuse" onPress={() => emit(JSON.stringify({type:"session.event",sessionId:"chat",requestId:"stop",
      event:{kind:"error",data:{message:"Failed",takeover:"stopFailed"}}}))}><Text>Refuse</Text></Button>
    <Text>{last()}</Text>
    <ComposerCard store={store} />
    <BranchDialog store={store}/>
  </View>;
});

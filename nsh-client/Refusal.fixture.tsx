import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { ComposerCard } from "./src/components/transcript/ComposerCard";
import { createKaxStore } from "./src/store";

mount(() => {
  let emit!: (msg: string) => void;
  const attempts = signal(0);
  const store = createKaxStore({
    onEvent(fn: typeof emit) { emit = fn; },
    sendInput() { attempts.update(n => n + 1); return "attempt-" + attempts(); },
  } as unknown as KaxClient, {onEvent() {}} as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  emit(JSON.stringify({type:"session.list.result",sessions:[{
    sessionId:"fixture",machineId:"local",state:"alive",vendor:"codex",lastSeq:0,cwd:"/app",
  }]}));
  store.selectedSessionId.set("fixture");
  store.sendMessage("Unsent prompt");
  const reject = () => emit(JSON.stringify({type:"session.event",requestId:"attempt-" + attempts(),
    sessionId:"fixture",event:{kind:"error",data:{message:"Keyboard in use"}}}));
  reject();
  return (
    <View class="flex-1">
      <Text>{"Attempts: " + attempts()}</Text>
      <Button testID="refuse" onPress={reject}><Text>Refuse</Text></Button>
      <Button testID="block" onPress={() => store.connectionState.set("disconnected")}><Text>Disconnect</Text></Button>
      <ComposerCard store={store} />
    </View>
  );
});

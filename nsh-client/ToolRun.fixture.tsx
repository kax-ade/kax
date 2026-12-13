import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { SessionColumn } from "./src/components/SessionColumn";
import type { KaxClient } from "kax-native";

mount(() => {
  let emit!: (raw:string) => void;
  const store = createKaxStore({onEvent(fn:typeof emit) {emit = fn;}} as unknown as KaxClient);
  store.selectedSessionId.set("fixture");
  const roster = JSON.stringify({type:"session.list.result",sessions:[
    {sessionId:"fixture",machineId:"local",vendor:"codex",cwd:"/repo",state:"alive",lastSeq:0}]});
  emit(roster);
  let seq = 0;
  function push(kind: string, data: Record<string, unknown>) {
    emit(JSON.stringify({
      type: "session.event", sessionId: "fixture", seq: ++seq, ts: "", event: { kind, data },
    }));
    emit(roster);
  }
  push("tool_call", { id: "1", name: "Bash", input: { command: "git status" } });
  return (
    <View class="flex-1">
      <Button testID="plan" onPress={()=>{
        push("state_update",{state:"running"});
        push("plan",{entries:[{content:"Read files",status:"completed"},{content:"Run checks",status:"in_progress"}]});
        push("tool_result",{id:"1",output:"clean"});
      }}><Text>Plan</Text></Button>
      <Button testID="settle" onPress={()=>push("state_update",{state:"idle"})}><Text>Settle</Text></Button>
      <Button testID="batch" onPress={() => {
        push("user_message", { text: "Check branches" });
        push("tool_call", { toolCallId: "cell", name: "exec", input:
          "text(await tools.exec_command({cmd:'git branch'})); text(await tools.exec_command({cmd:'git tag'}))" });
        push("tool_result", { toolCallId: "cell", output: JSON.stringify([
          { i: 1, status: "fulfilled", value: { output: "v1.2", exit_code: 0, chunk_id: "b", wall_time_seconds: 0.2 } },
          { i: 0, status: "fulfilled", value: { output: "* feature", exit_code: 0, chunk_id: "a", wall_time_seconds: 0.1 } },
        ]) });
      }}><Text>Batch</Text></Button>
      <Button testID="fragment" onPress={() => push("assistant_text", { text: "Partial answer.\n\n".repeat(28) })}><Text>Fragment</Text></Button>
      <Button testID="essay" onPress={() => {
        push("user_message", { text: "Explain" });
        push("assistant_text", { text: "A long paragraph.\n\n".repeat(80) });
      }}><Text>Essay</Text></Button>
      <Button testID="stop" onPress={() => push("turn_complete", {})}><Text>Stop</Text></Button>
      <Button testID="error" onPress={() => push("error", { message: "Late error" })}><Text>Error</Text></Button>
      <Button testID="long" onPress={() => push("tool_result", { id: "1", output: "line\n".repeat(14) + "last" })}><Text>Long</Text></Button>
      <Button testID="round" onPress={() => {
        push("user_message", { text: "Explain the change" });
        push("tool_call", { id: "3", name: "Bash", input: { command: "git log" } });
        push("tool_result", { id: "3", output: "one commit" });
        push("assistant_text", { text: "One change" });
      }}><Text>Round</Text></Button>
      <Button testID="append" onPress={() => push("tool_call", { id: "2", name: "Bash", input: { command: "git diff" } })}><Text>Append</Text></Button>
      <Button testID="finish" onPress={() => {
        push("tool_result", { id: "1", output: "clean", exitCode: 0 });
        push("tool_result", { id: "2", output: "unchanged", exitCode: 0 });
      }}><Text>Finish</Text></Button>
      <SessionColumn store={store} />
    </View>
  );
});

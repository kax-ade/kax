import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { SessionColumn } from "./src/components/SessionColumn";
import { emptyTranscriptState, reduceSessionEvent } from "./src/transcript";

mount(() => {
  const store = createKaxStore();
  store.selectedSessionId.set("fixture");
  function push(kind: string, data: Record<string, unknown>) {
    const previous = store.transcripts().fixture ?? emptyTranscriptState();
    store.transcripts.set({ fixture: reduceSessionEvent(previous, {
      type: "session.event", sessionId: "fixture", seq: previous.lastSeq + 1, ts: "", event: { kind, data },
    }) });
  }
  push("tool_call", { id: "1", name: "Bash", input: { command: "git status" } });
  return (
    <View class="flex-1">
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

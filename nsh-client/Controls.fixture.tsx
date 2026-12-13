import { mount, View } from "nsh";
import { SessionRow } from "./src/components/ChatList";
import { DraftPanel } from "./src/components/transcript/DraftPanel";
import { createKaxStore } from "./src/store";

mount(() => {
  const store = createKaxStore();
  store.spawnCwd.set("C:/work/kax");
  store.machineModels.set([{ vendor: "codex", id: "example", label: "Example" }]);
  return (
    <View class="flex-1">
      <View class="w-[308px]">
        <SessionRow store={store} session={{
          vendor: "codex", sessionId: "fixture", lastSeq: 1, machineId: "local",
          title: "Example session", cwd: "C:/work/kax", modifiedAt: new Date().toISOString(),
        }} />
      </View>
      <DraftPanel store={store} />
    </View>
  );
});

import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient, RelayFleetClient } from "kax-native";
import { WorkspacePageHost } from "./src/components/pages/WorkspacePageHost";
import { createKaxStore } from "./src/store";

mount(() => {
  const log = signal("");
  const workspace = {workspaceId:"studio", name:"North", role:"owner" as const,
    createdAt:"2026-01-01T12:00:00Z", trustMode:"trusted" as const, projects:[]};
  const store = createKaxStore({onEvent:()=>{}} as unknown as KaxClient, {
    onEvent:()=>{},
    relayUserId:"me", relayUrl:"https://workspace.invalid",
    updateWorkspace: async (id:string, name:string|null, visibility:string|null, description:string|null) => {
      log.set(JSON.stringify([id,name,visibility,description]));
      return JSON.stringify({...workspace,name:name || workspace.name,visibility:visibility ?? "private",description});
    },
  } as unknown as RelayFleetClient);
  store.relayUrl.set("https://workspace.invalid");
  store.relayAccountId.set("alice");
  store.relayState.set("connected");
  store.shared.workspaces.set([workspace]);
  store.shared.selected.set(workspace.workspaceId);
  store.openWorkspacePage("workspaceSettings");
  return <View class="flex-1">
    <WorkspacePageHost store={store}/>
    <Text>{log()}</Text>
    <Button testID="revoke" onPress={()=>store.shared.workspaces.set([{...workspace,role:"viewer"}])}><Text>Viewer</Text></Button>
    <Button testID="private" onPress={()=>store.shared.workspaces.set([{...workspace,trustMode:"private"}])}><Text>Encrypted</Text></Button>
    <Button testID="switch" onPress={()=>{
      store.shared.workspaces.set([{...workspace,workspaceId:"second",name:"South"}]);
      store.shared.selected.set("second");
      store.openWorkspacePage("workspaceSettings");
    }}><Text>Switch</Text></Button>
  </View>;
});

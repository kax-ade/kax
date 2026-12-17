import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient } from "kax-native";
import { createKaxStore } from "./src/store";
import { DraftPanel } from "./src/components/transcript/DraftPanel";
import { ComposerCard } from "./src/components/transcript/ComposerCard";
import { PromptSettings } from "./src/components/PromptSettings";

mount(()=>{
  let receive!:(raw:string)=>void;
  let seq=0;
  const sent=signal("");
  const pane=signal("draft");
  let settings={enabled:true,vendor:"claude",instruction:"Use plain language."};
  let version="v1";
  function snapshot(requestId?:string) {
    receive(JSON.stringify({type:"machine.promptEnhancement.result",requestId,machineId:"local",
      version,ready:settings.enabled,planReview:true,settings}));
  }
  const store=createKaxStore({
    onEvent(fn:typeof receive){receive=fn;},
    attachSession(){},
    sendInput(_id:string,text:string) {sent.set(text);return "sent";},
    spawnSession(){sent.set("started");return "spawn";},
    promptAction(raw:string) {
      const q=JSON.parse(raw);
      const requestId="request-"+(++seq);
      if (q.cancel) return q.cancel;
      if (q.settings) {settings=q.settings;version="v"+seq;}
      setTimeout(()=>{
        if (!q.draft) snapshot(requestId);
        else receive(JSON.stringify({type:"prompt.enhance.result",requestId,machineId:"local",
          purpose:q.purpose,vendor:"claude",outcome:"ok",text:!q.purpose?"Improve the release notes":
            q.draft.includes("Requested revision:")?"Check the tests first.":"Read the changelog and prepare a draft."}));
      },15);
      return requestId;
    }
  } as unknown as KaxClient);
  store.connectionState.set("connected");
  store.draftMode.set(true);
  receive(JSON.stringify({type:"project.list.result",projects:[{projectId:"demo",machineId:"local",name:"Example",path:"/repo"},
    {projectId:"docs",parentProjectId:"demo",machineId:"local",name:"Notes",path:"/design/notes"}]}));
  receive(JSON.stringify({type:"session.list.result",sessions:[{sessionId:"chat",machineId:"local",cwd:"/repo",state:"dead",vendor:"codex",lastSeq:0},
    {sessionId:"notes",machineId:"local",cwd:"/design/notes",state:"dead",vendor:"codex",lastSeq:0}]}));
  store.openNewChatDraft("/repo","local");
  store.spawnVendor.set("claude");
  store.draftText.set("Update the notes");
  return <View class="flex-1 bg-background p-3 gap-3">
    <View class="flex-row gap-2">
      <Button testID="settings" onPress={()=>pane.set("settings")}><Text class="text-foreground">Settings</Text></Button>
      <Button testID="chat" onPress={()=>{store.draftMode.set(false);store.selectedSessionId.set("chat");
        store.composerDraft.set("Check the app");pane.set("chat");}}><Text class="text-foreground">Chat</Text></Button>
      <Button testID="external" onPress={()=>{version="remote";settings.instruction="Remote";snapshot();}}>
        <Text class="text-foreground">Update</Text></Button>
    </View>
    {pane()==="settings"?<PromptSettings store={store} request={{machineId:"local",machineName:"Local",section:"promptEnhancement"}}/>:
      pane()==="chat"?<ComposerCard store={store}/>:<DraftPanel store={store}/>}
    <Text class="text-foreground">{"Sent: "+sent()}</Text>
  </View>;
});

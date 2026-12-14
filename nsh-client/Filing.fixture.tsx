import { mount, View } from "nsh";
import type { KaxClient } from "kax-native";
import { DEFAULT_SETTINGS } from "./src/settings";
import { createKaxStore } from "./src/store";
import { Sidebar } from "./src/components/Sidebar";

mount(()=>{
  let receive!:(raw:string)=>void;
  const rows=["Review the build","Check the logs","Compare release notes"].map((name,i)=>({
    sessionId:"test-"+i,machineId:"local",vendor:"codex",name,title:name,state:"dead",
    cwd:"/repo",modifiedAt:new Date(Date.now()-[45,32,12][i]*86400000).toISOString(),lastSeq:1,
  }));
  let seq=0;
  const store=createKaxStore({
    onEvent(fn:typeof receive) {receive=fn;},
    setDone(sessionId:string,done:boolean) {
      const requestId="file-"+(++seq);
      const summary={...rows.find(r=>r.sessionId===sessionId),done};
      setTimeout(()=>receive(JSON.stringify({type:"session.lifecycle",sessionId,requestId,change:"created",summary})),0);
      return requestId;
    },
  } as unknown as KaxClient);
  store.settings.set(DEFAULT_SETTINGS);
  store.connectionState.set("connected");
  store.draftMode.set(true);
  receive(JSON.stringify({type:"project.list.result",projects:[{machineId:"local",projectId:"test",name:"Example project",path:"/repo"}]}));
  receive(JSON.stringify({type:"session.list.result",sessions:rows}));
  return <View class="flex-1 bg-background"><View class="w-[300px] flex-1"><Sidebar store={store}/></View></View>;
});

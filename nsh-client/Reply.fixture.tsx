import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { SessionColumn } from "./src/components/SessionColumn";
import { createKaxStore } from "./src/store";
import type { KaxClient } from "kax-native";

mount(()=>{
  const calls=signal<string[]>([]);
  let emit!:(raw:string)=>void;
  let run:Record<string,unknown>;
  let id=0;
  const store=createKaxStore({
    onEvent(fn:typeof emit){emit=fn;},
    recoveryId:()=>"run-"+(++id),
    replyCommand(raw:string){
      const cmd=JSON.parse(raw);
      const action=cmd.type.split(".").pop();
      if(action==="resize")return;
      calls.update(rows=>[...rows,action]);
      if(action==="run"){
        if(cmd.command!=="pwd" || cmd.sessionId!=="chat") throw Error("Wrong command");
        run={...cmd,type:undefined,cwd:"/repo",terminalId:"reply-1",status:"running"};
      } else if(cmd.runId!==run.runId) throw Error("Wrong run");
      else if (action==="attach"){
        emit(JSON.stringify({type:"reply.command.state",run}));
        emit(JSON.stringify({type:"shell.snapshot",terminalId:"reply-1",dataB64:btoa("\x1b[32m/repo\x1b[0m\xe2")}));
        emit(JSON.stringify({type:"shell.output",terminalId:"reply-1",dataB64:btoa("\x9c\x93")}));
      } else if(action==="stop"){
        run={...run,status:"stopped"};
        emit(JSON.stringify({type:"reply.command.state",run}));
      }
    },
  } as unknown as KaxClient);
  const summary={sessionId:"chat",machineId:"local",vendor:"codex",cwd:"/repo",state:"alive",lastSeq:0};
  const roster=()=>emit(JSON.stringify({type:"session.list.result",sessions:[summary]}));
  let seq=0;
  function push(kind:string,text=""){
    emit(JSON.stringify({type:"session.event",sessionId:"chat",seq:++seq,event:{kind,data:kind==="state_update"?{state:"idle"}:{text}}}));
    roster();
  }
  store.connectionState.set("connected");
  store.selectedSessionId.set("chat");
  roster();
  push("user_message","Which folder?");
  push("assistant_text","Try this\n\n~~~sh\npwd\n~~~\n\n~~~bash\npwd\npwd\n~~~\n\n~~~txt\npwd\n~~~\n\n~~~sh\npwd");
  return <View class="flex-1">
    <Text>{calls().join(",")||"No commands"}</Text>
    <Button testID="finish" onPress={()=>push("state_update")}><Text>Finish</Text></Button>
    <Button testID="offline" onPress={()=>store.connectionState.set("disconnected")}><Text>Offline</Text></Button>
    <Button testID="online" onPress={()=>store.connectionState.set("connected")}><Text>Online</Text></Button>
    <Button testID="observe" onPress={()=>emit(JSON.stringify({type:"presence",sessionId:"chat",
      viewers:[{userId:"local-nsh",name:"Local",role:"observer"}]}))}><Text>Observe</Text></Button>
    <SessionColumn store={store}/>
  </View>;
});

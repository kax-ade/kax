import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient } from "kax-native";
import { LocalHomePage } from "./src/components/pages/LocalHomePage";
import { createKaxStore } from "./src/store";

mount(()=>{
  let emit!:(raw:string)=>void;
  let seq=0;
  let changed=false;
  const calls=signal<string[]>([]);
  const edit={action:"remove-key",target:"codex-config",path:["obsolete"],file:"/repo/config.toml",key:"obsolete",before:"true"};
  const undo={target:edit.target,path:edit.path,backup:"config.bak",written:"a".repeat(64)};
  const store=createKaxStore({
    onEvent(callback:typeof emit){emit=callback;},
    refresh(){},
    machineEnvironment(machineId:string,raw:string) {
      const body=JSON.parse(raw);
      const requestId="env-"+(++seq);
      const action=body.action;
      calls.update(list=>[...list,action]);
      const check=action==="check";
      if (action==="fix" && (body.expectedBefore!=="true" || body.edit.path[0]!=="obsolete" || body.edit.file)) throw Error("wrong edit");
      if (action==="undo" && body.undo.written!==undo.written) throw Error("wrong backup");
      const refused=action==="fix" && calls().filter(x=>x==="fix").length===1;
      if (!check && !refused) changed=action==="fix";
      if (changed && check) {
        setTimeout(()=>emit(JSON.stringify({type:"session.event",sessionId:"vcs",seq:1,requestId,
          event:{kind:"error",data:{message:"Unable to refresh"}}})),10);
        return requestId;
      }
      const result=check ? {type:"machine.environment.result",issues:[
        {id:"unknown",kind:"config-unknown-key",vendor:"codex",subject:"obsolete",file:edit.file,edit},
        {id:"models",kind:"model-not-served",vendor:"codex",subject:"example",models:["example-model"]},
      ]}:{type:"machine.environment.fix.result",file:edit.file,key:edit.key,backup:"/repo/config.bak",
        ...(changed?{undo}:{restored:"key"})};
      setTimeout(()=>{
        emit(JSON.stringify({...result,machineId:"other",requestId,issues:[]}));
        emit(JSON.stringify(refused?{type:"session.event",sessionId:"vcs",seq:1,requestId,
          event:{kind:"error",data:{message:"The file changed"}}}:{...result,machineId,requestId}));
      },check?10:800);
      return requestId;
    },
  } as unknown as KaxClient);
  store.daemonInfo.set({machineId:"home",capabilities:["codex"],kaxVersion:"0.2.25"});
  store.connectionState.set("connected");
  return <View class="flex-1">
    <Text>{calls().join(",")}</Text>
    <Button testID="disconnect" onPress={()=>store.connectionState.set("disconnected")}><Text>Disconnect</Text></Button>
    <LocalHomePage store={{...store,updateSettings:patch=>{
      const next={...store.settings(),...patch};
      store.settings.set(next);
      return next;
    }}}/>
  </View>;
});

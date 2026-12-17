import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { KaxClient } from "kax-native";
import { LocalHomePage } from "./src/components/pages/LocalHomePage";
import { createKaxStore } from "./src/store";

mount(()=>{
  let emit!:(raw:string)=>void;
  let seq=0;
  let changed=false;
  let tested=false;
  let repaired=false;
  let failRead=false;
  const info=signal("");
  function reply(body:object) {
    const requestId="read-"+(++seq);
    setTimeout(()=>emit(JSON.stringify({...body,requestId})),15);
    return requestId;
  }
  function providers() {
    return reply({type:"machine.providers.result",providers:[
      {vendor:"codex",mode:"cli",profiles:[],probe:tested?{state:"pass",route:"cli"}:
        {state:"fail",route:"cli",error:"Service refused the test message"}},
    ],models:[]});
  }
  const calls=signal<string[]>([]);
  const edit={action:"remove-key",target:"codex-config",path:["obsolete"],file:"/repo/config.toml",key:"obsolete",before:"true"};
  const undo={target:edit.target,path:edit.path,backup:"config.bak",written:"a".repeat(64)};
  const store=createKaxStore({
    onEvent(callback:typeof emit){emit=callback;},
    refresh(){},
    machineNode(machineId:string) {
      const system={path:"/bin/node",source:"system",version:"22.0"};
      return reply({type:"machine.node.result",machineId,version:"v1",installing:false,resolution:{
        node:system,system,systemError:null,managed:null,minimumMajor:20,managedVersion:"24",
        configured:repaired?null:{path:"/bad/node",error:"Invalid executable",version:null}}});
    },
    readProviders:providers,
    providerAuth:(id:string,vendor:string,raw:string)=>{
      info.set([id,vendor,JSON.parse(raw).action].join(":"));
      tested=true;
      return providers();
    },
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
      if (failRead && check) {
        failRead=false;
        setTimeout(()=>emit(JSON.stringify({type:"session.event",sessionId:"vcs",seq:1,requestId,
          event:{kind:"error",data:{message:"Server inspection failed"}}})),10);
        return requestId;
      }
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
    <Text>{info()}</Text>
    <Text>{store.machineSettingsTarget()?.section??""}</Text>
    <Button testID="inspect-fail" onPress={()=>{failRead=true;store.daemonInfo.update(d=>({...d!,capabilities:["codex","claude"]}));}}><Text>Fail check</Text></Button>
    <Button testID="repair" onPress={()=>{repaired=true;}}><Text>Repair</Text></Button>
    <Button testID="register" onPress={()=>store.localProjects.set([{machineId:"home",projectId:"p",name:"Repo",path:"/repo"}])}>
      <Text>Register</Text>
    </Button>
    <Button testID="disconnect" onPress={()=>store.connectionState.set("disconnected")}><Text>Disconnect</Text></Button>
    <LocalHomePage store={{...store,updateSettings:patch=>{
      const next={...store.settings(),...patch};
      store.settings.set(next);
      return next;
    }}}/>
  </View>;
});

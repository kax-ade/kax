import {mount,signal,Text,View} from "nsh";
import {Button} from "nsh/base";
import {MessageCoins} from "./src/components/transcript/MessageCoins";
import {createKaxStore} from "./src/store";
import type {KaxClient,RelayFleetClient} from "kax-native";

mount(()=>{
  let emit:(raw:string)=>void;
  let serial=0;
  const log=signal("No changes");
  const text="Create the moonlit courtyard.";
  const store=createKaxStore({
    onEvent(fn:typeof emit){emit=fn;},
    sendInput(id:string,value:string){log.set("Ordinary: "+value);return "sent";},
    messageCoins(machineId:string,sessionId:string,workspacePath:string,action:string,raw:string){
      const requestId="r-"+(++serial),params=JSON.parse(raw);
      const accountId="Alex",server="https://gearzero.ai";
      const value=action==="quote"?{machineId,sessionId,project:workspacePath,accountId,server,coins:300,limit:params.limit,
        remaining:params.limit,spent:0,held:0,token:"b".repeat(32),kind:"send",text:params.text,words:null}:
        {mode:"standing",paused:false,pendingDeliveries:0};
      setTimeout(()=>emit(JSON.stringify({type:"plugin.result",requestId,instanceId:"composer-"+sessionId,
        context:{machineId,sessionId,workspacePath},pluginId:"kax.gear-zero-assets",
        contributionId:"kax.gear-zero-assets.editor",result:{ok:true,value}})),10);
      return requestId;
    },
  } as unknown as KaxClient,{onEvent(){}} as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  store.daemonInfo.set({machineId:"desktop"});
  store.machinePlugins.set({desktop:[{enabled:true,manifest:{id:"kax.gear-zero-assets",name:"Gear Zero Assets",version:"1"}}]});
  emit!(JSON.stringify({type:"session.list.result",sessions:[{sessionId:"game",machineId:"desktop",state:"alive",
    vendor:"codex",cwd:"C:/game",lastSeq:0,tracked:true}]}));
  store.draftMode.set(false);
  store.selectedSessionId.set("game");
  return <View class="flex-1 bg-background p-4">
    <Text class="text-sm text-foreground">{log()}</Text>
    <MessageCoins store={store}/>
    <Button testID="send" onPress={()=>{store.coins.limit.set("20");void store.sendMessage(text);}}>
      <Text class="text-sm text-foreground">Send</Text>
    </Button>
  </View>;
});

import {mount,signal,Text,View} from "nsh";
import {Button} from "nsh/base";
import {SessionColumn} from "./src/components/SessionColumn";
import {createKaxStore} from "./src/store";
import type {KaxClient,RelayFleetClient} from "kax-native";

mount(()=>{
  let emit!:(raw:string)=>void;
  let serial=0, dismissed=false, closed=false, changed=false;
  const log=signal("No changes");
  const uuid=(n:number)=>"01234567-89ab-4def-8123-01234567890"+n;
  const version="a".repeat(64);
  const sha256="ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  let exported=false,imported=false;
  const editor={id:uuid(1),gameId:"forest",chatId:"game",thing:"Oak",sourcePath:"models/oak.glb",
    sourceVersion:version,savedVersion:version,revision:2};
  const store=createKaxStore({
    onEvent(fn:typeof emit){emit=fn;},
    sendInput(){log.set("Unexpected agent input");},
    blenderSaves(machineId:string,sessionId:string,workspacePath:string,method:string,raw:string){
      const requestId="r-"+(++serial),params=JSON.parse(raw);
      const rows=sessionId!=="game"?[]:[1,2].map(revision=>({editor,available:true,save:{id:uuid(1+revision),
        revision,version,at:1797111070+revision,...(revision===1?
          {resultId:uuid(4),status:closed?"completed":"reviewed",closedResultStatus:"failed"}:
          exported?{resultId:uuid(5),status:"reviewed"}:{status:dismissed?"dismissed":"waiting"})}}));
      let value:unknown;
      if(method==="blender.editor.saves")value={generation:version,offset:0,rows,total:rows.length,next:null,older:5};
      else if(method==="blender.history")value={receipts:[{id:uuid(4),gameId:"forest",status:"failed",
        inspection:changed?"changed":"original",report:{editor,saveEventId:uuid(2),exportChatId:"game"}},
        ...(exported?[{id:uuid(5),gameId:"forest",status:imported?"imported":"ready",options:{operation:"editor-export"},
          sha256,report:{editor,saveEventId:uuid(3),exportChatId:"game"}}]:[])]};
      else if(method==="model.read")value={gameId:"forest",version,thingsVersion:version,path:editor.sourcePath,
        things:[{id:"Oak",file:editor.sourcePath,final:false}]};
      else if(method==="blender.program.discover")value={selected:{available:true,changed:false,executable:"C:/Blender/blender.exe"}};
      else if(method==="blender.editor.export" && params.expectedSavedVersion===version && params.saveId===uuid(3)){
        exported=true;value={id:uuid(5)};log.set("Exported");
      }
      else if(method==="blender.bindIntent")value={id:"intent",settlementToken:"token"};
      else if(method==="blender.page")value={offset:0,size:3,base64:"YWJj",sha256,next:null};
      else if(method==="blender.importing")value={attemptId:"attempt"};
      else if(method==="catalogue.import.begin")value={id:"upload"};
      else if(method==="catalogue.import.chunk" && params.base64==="YWJj")value={};
      else if(method==="catalogue.import.finish")value={path:"assets/oak.glb",version};
      else if(method==="blender.imported"){imported=true;value={};}
      else if(method==="model.replace" && imported && params.source==="assets/oak.glb" && params.blenderIntentId==="intent"){
        log.set("Bound");value={path:editor.sourcePath,version};
      }
      else if(method==="blender.bindingEnded")value={};
      else {
        if(sessionId!=="game" || params.id!==editor.id || params.expectedGameId!=="forest")throw Error("Wrong chat");
        if(method==="blender.editor.dismissSave" && params.saveId===uuid(3))dismissed=true;
        else if(method==="blender.editor.closeSave" && params.saveId===uuid(2) && params.resultId===uuid(4) &&
          params.expectedResultStatus==="failed" && params.expectedInspection==="original" && !changed)closed=true;
        else throw Error("Wrong action");
        log.set(method);
      }
      const design=!method.startsWith("blender.");
      setTimeout(()=>emit(JSON.stringify({type:"plugin.result",requestId,instanceId:"blender-saves:"+sessionId,
        context:{machineId,sessionId,workspacePath},pluginId:design?"kax.game-design":"kax.3d-previewer",
        contributionId:design?"kax.game-design.assets":"kax.3d-previewer.editor",result:{ok:true,value}})),10);
      return requestId;
    },
  } as unknown as KaxClient,{onEvent(){}} as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  store.daemonInfo.set({machineId:"desktop"});
  store.machinePlugins.set({desktop:[{enabled:true,manifest:{id:"kax.3d-previewer",name:"3D Asset Studio",version:"1"}},
    {enabled:true,manifest:{id:"kax.game-design",name:"Game Design",version:"1"}}]});
  emit(JSON.stringify({type:"session.list.result",sessions:["game","other"].map(sessionId=>({sessionId,machineId:"desktop",
    state:"alive",vendor:"codex",cwd:"C:/game",lastSeq:0,tracked:true}))}));
  store.draftMode.set(false);
  store.selectedSessionId.set("game");
  return <View class="flex-1 bg-background">
    <View class="flex-row gap-4">
      <Text class="text-sm text-foreground">{log()}</Text>
      <Button testID="change" onPress={()=>{changed=true;}}><Text>Change receipt</Text></Button>
      <Button testID="switch" onPress={()=>store.selectedSessionId.set("other")}><Text>Switch</Text></Button>
      <Button testID="observe" onPress={()=>emit(JSON.stringify({type:"presence",sessionId:"game",
        viewers:[{userId:"local-nsh",name:"Local",role:"observer"}]}))}><Text>Observe</Text></Button>
    </View>
    <SessionColumn store={store}/>
  </View>;
});

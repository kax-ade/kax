import {mount,signal,Text,View} from "nsh";
import {Button} from "nsh/base";
import {ImagePane} from "./src/components/transcript/ToolImages";
import {createKaxStore} from "./src/store";
import type {KaxClient,RelayFleetClient} from "kax-native";

mount(()=>{
  let emit!:(raw:string)=>void;
  const uploads=signal(0),sends=signal(0);
  let collide=false;
  const store=createKaxStore({
    onEvent(fn:typeof emit){emit=fn;},
    sendInput(){sends.update(n=>n+1);},
    async uploadAttachment(machine:string,root:string,name:string,payload:string){
      if(machine!=="desktop" || root!=="/game" || name!=="evidence-1.png" || !payload.startsWith("iVBOR"))throw Error("Wrong destination");
      uploads.update(n=>n+1);
      if(collide)store.composerDraft.set("Existing work");
      return "/game/.kax/attachments/sample.png";
    },
  } as unknown as KaxClient,{onEvent(){}} as unknown as RelayFleetClient);
  store.connectionState.set("connected");
  store.daemonInfo.set({machineId:"desktop"});
  store.localProjects.set([{projectId:"repo",path:"/game",name:"Forest",machineId:"desktop"}]);
  emit(JSON.stringify({type:"session.list.result",sessions:[{sessionId:"design",machineId:"desktop",
    state:"alive",vendor:"codex",cwd:"/game",lastSeq:0,tracked:true}]}));
  store.draftMode.set(false);
  store.selectedSessionId.set("design");
  const sample="iVBORw0KGgoAAAANSUhEUgAAACAAAAASCAYAAAA6yNxSAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAABkSURBVEhL7c7BDYAgEERR2qArS7EDS8fM9YsbGY1kEw7vQtjML7XubabCh7+tgLwB7dgu+OcJK4DDbyKGAzjYw5tIrgAO3eFdZChAONbDm0i+AOGgOy5WgHDYGRc74CsrYHrACQhC/HZ8EQZVAAAAAElFTkSuQmCC";
  store.openImage(store.imageOwner(),"Tile","data:image/png;base64,"+sample,"/game/art/tile.png");
  const tab=store.activeReferenceTab();
  if(tab?.kind!=="image")throw Error("Missing image");
  return <View class="flex-1 bg-background">
    <Text class="text-sm text-foreground">{"Uploads "+uploads()+" · Sends "+sends()}</Text>
    <Text class="text-sm text-foreground">{store.composerDraft()||"Empty composer"}</Text>
    <Button testID="collide" onPress={()=>{collide=true;}}><Text>Type while staging</Text></Button>
    <ImagePane store={store} tab={tab}/>
  </View>;
});

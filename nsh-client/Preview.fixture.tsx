import {mount,signal,Text,View} from "nsh";
import {Button} from "nsh/base";
import type {KaxClient,RelayFleetClient} from "kax-native";
import {createKaxStore} from "./src/store";
import {ReferenceColumn} from "./src/components/ReferenceColumn";
import type {SessionSummary} from "./src/types";

mount(()=>{
  const read=signal("");
  const reads=signal(0);
  const fake=(name:string)=>({onEvent:()=>{},attachSession:()=>{},
    browseRoots:async()=>JSON.stringify({home:"/home",roots:[{name:"Home",path:"/home"}]}),
    listDir:async(machine:string,path:string)=>JSON.stringify({path,entries:[{name:"code.ts",path:path+"/code.ts",isDir:false}]}),
    readFile:async(machine:string,path:string)=>{
      reads.update(n=>n+1);
      read.set([name,machine,path].join(":"));
      return JSON.stringify({path,content:path.endsWith(".md")?"# Release notes\n\nSee **checklist**.":"hello",
        bytes:5,language:path.endsWith(".md")?"markdown":"typescript",isBinary:false});
    }});
  const store=createKaxStore(fake("local") as unknown as KaxClient,fake("remote") as unknown as RelayFleetClient);
  const selected=signal<SessionSummary|null>(null);
  store.activeSession=selected;
  store.activeSessionSubagents=()=>selected()?[{...selected()!,sessionId:"child",title:"Check permissions",parentSessionId:"s"}]:[];
  store.connectionState.set("connected");
  store.settings.set({...store.settings(),remoteFeaturesExperiment:true});
  store.relayState.set("connected");
  store.remoteMachines.set([{machineId:"west",name:"West",online:true,capabilities:[]}]);
  store.openPreviewPlaceholder();
  return <View class="flex-1 flex-row bg-background">
    <View class="gap-3 p-6">
      <Button testID="open-md" onPress={()=>void store.openFileInReference("/docs/notes.md",undefined,"relay","west")}>
        <Text class="text-foreground">Open notes</Text></Button>
      <Button testID="edit-md" onPress={()=>store.updateFileTabContent(store.activeReferenceTab()!.id,"# Revised notes")}>
        <Text class="text-foreground">Edit notes</Text></Button>
      {(["local","relay"] as const).map(origin=><Button testID={origin} onPress={()=>selected.set({
        origin,machineId:origin==="local"?"local":"west",sessionId:"s",lastSeq:0,vendor:"codex",title:"Release",cwd:"/repo"})}>
        <Text class="text-foreground">{origin}</Text></Button>)}
      <Text>{read()}</Text><Text>{"Reads: "+reads()}</Text><Text>{store.workspaceDialog()}</Text>
    </View>
    <ReferenceColumn store={store}/>
  </View>;
});

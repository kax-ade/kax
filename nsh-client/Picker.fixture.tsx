import { mount, Text, View, signal } from "nsh";
import { createKaxStore } from "./src/store";
import { RemoteFolderPicker } from "./src/components/pages/RemoteFolderPicker";

mount(()=>{
  const store=createKaxStore();
  const machine={machineId:"west",name:"West",online:true,capabilities:[]};
  store.relayState.set("connected");
  store.remoteMachines.set([machine]);
  const result=signal("");
  const target={machine,store:{...store,browseRemote:async (_id:string,path?:string)=>{
    if (!path) {
      await new Promise<void>(done=>setTimeout(done,450));
      return {home:"/home/test",roots:[{name:"Home",path:"/home/test"}]};
    }
    if (path==="/other") store.relayAccountId.set("other");
    if(path==="/home/test/tools") {
      await new Promise<void>(done=>setTimeout(done,150));
      return {path,entries:[{name:"node",path:path+"/node",isDir:false}]};
    }
    if (path!=="/home/test" && path!=="/repo") throw new Error("No directory");
    return {path,truncated:path==="/home/test",entries:[{name:"hello.ts",path:path+"/hello.ts",isDir:false},
      {name:"tools",path:path+"/tools",isDir:true},{name:".private",path:path+"/.private",isDir:true}]};
  }}};
  return <View class="flex-1 bg-background">{result()?<Text>{result()}</Text>:
    <RemoteFolderPicker file target={target} initial="" select={result.set} cancel={()=>result.set("Cancelled")}/>}</View>;
});

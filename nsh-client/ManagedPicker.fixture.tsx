import {mount,signal,Text,View} from "nsh";
import {createKaxStore} from "./src/store";
import {RemoteFolderPicker} from "./src/components/pages/RemoteFolderPicker";

mount(()=>{
  const machine={machineId:"west",name:"West",online:true,capabilities:[]};
  const store=createKaxStore();
  store.relayState.set("connected");
  store.remoteMachines.set([machine]);
  const id="kax.remote-file-manager";
  store.settings.update(s=>({...s,installedPlugins:[id],disabledAppPlugins:[]}));
  store.machinePlugins.set({west:[{enabled:true,blocked:[],manifest:{id,name:"Files",version:"1",
    contributions:[{id:id+".editor",kind:"editor",title:"Files",scope:{min:"project",max:"session"}}]}}]});
  const result=signal("");
  let first=true;
  const target={machine,store:{...store,browseRemote:async(host:string,path?:string)=>{
    if(host!=="west")throw Error("Wrong machine");
    if(!path){
      if(first){first=false;throw Error("Temporary disconnection");}
      return {home:"/home/test",roots:[{name:"Home",path:"/home/test"},{name:"Code",path:"/code"}]};
    }
    if(path==="/other")store.relayAccountId.set("changed");
    if(path==="/missing")throw Error("Folder unavailable");
    return {path,parent:"/",entries:[{name:"src",isDir:true,path:path+"/src"},
      {name:"main.rs",isDir:false,path:path+"/main.rs"}]};
  }}};
  return <View class="flex-1">{result()?<Text>{result()}</Text>:
    <RemoteFolderPicker file target={target} initial="" select={result.set} cancel={()=>result.set("Cancelled")}/>}</View>;
});

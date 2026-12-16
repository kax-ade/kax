import { keymap, mount, signal, Text, View } from "nsh";
import { LocalHomePage } from "./src/components/pages/LocalHomePage";
import { localWorktrees } from "./src/worktrees";
import { createKaxStore } from "./src/store";

mount(() => {
  const store = createKaxStore();
  store.connectionState.set("connected");
  const calls = signal<string[]>([]);
  const row = (id:string) => ({worktreeId:id,projectId:"p",ref:id==="head"?"HEAD":id,path:"/repo/"+id,
    status:{state:"clean" as const,changedFiles:0},diskBytes:1000000,isPrimary:false,idle:true});
  const list = (ids:string[],sizes=true) => inventory.handle({type:"worktree.list.result",projectId:"p",worktrees:ids.map(id=>({...row(id),diskBytes:sizes?1000000:undefined}))});
  const inventory = localWorktrees({
    listWorktrees:(_id,sizes) => {
      list(["head","keep","refused","dirty"],sizes);
    },
    removeIdleWorktree:(id,deleteRef,requestId)=>{
      if (id==="head") {
        list(["head","keep","refused","dirty","later"],false);
        inventory.handle({type:"worktree.status",worktreeId:"dirty",status:{state:"dirty",changedFiles:1}});
      }
      calls.update(prev=>[...prev,id+":"+deleteRef]);
      if (id==="refused") inventory.handle({type:"session.event",event:{kind:"error",data:{message:"Branch now in use"}},requestId});
      else inventory.handle({type:"worktree.lifecycle",worktree:row(id),change:"removed",requestId});
    },
  },()=>[{name:"Team",projectId:"p",vcs:{capabilities:{isolation:"worktree"}}} as import("./src/types").ProjectInfo],()=>[]);
  inventory.list();
  keymap.bind("f7",()=>list(["last"]),{when:"always",forFocus:true});
  keymap.bind("f6",()=>store.settings.update(s=>({...s,locale:"zh-CN"})),{when:"always",forFocus:true});
  return <View class="flex-1">
    <Text>{calls().join(",")}</Text>
    <LocalHomePage store={{...store,worktrees:inventory}}/>
  </View>;
});

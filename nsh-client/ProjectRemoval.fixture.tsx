import { keymap, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { createKaxStore } from "./src/store";
import { ProjectSettings } from "./src/components/pages/ProjectSettings";
import { projectEntries, projectKey } from "./src/projects";
import type { ProjectInfo } from "./src/types";

mount(()=>{
  const store=createKaxStore();
  const root={projectId:"one",machineId:"desk",path:"/code",name:"Blue sky"};
  const child={...root,projectId:"two",path:"/docs",name:"Docs",parentProjectId:"one"};
  const other={...root,projectId:"three",path:"/other",name:"Other"};
  const projects=signal<ProjectInfo[]>([root,child]);
  const calls=signal<string[]>([]);
  store.daemonInfo.set({machineId:"desk"});
  store.settings.set({...store.settings(),projectNames:{[projectKey(root)]:root.name}});
  const start=(action:string)=>{
    store.projectDialog.set({entry:projectEntries(projects())[0],section:"General"});
    mode=action;
  };
  keymap.bind("f6",()=>{
    if (mode==="promote") projects.set([{...child,parentProjectId:undefined}]);
    if (mode==="move") projects.set([other,{...child,parentProjectId:"three"}]);
  },{when:"always",forFocus:true});
  let mode="";
  const managed:typeof store={...store,projects,localProjects:projects,
    updateSettings:patch=>{store.settings.update(s=>({...s,...patch}));return store.settings();},
    changeProject:async(action,valid)=>{
      if (mode==="race") projects.set([root,other,{...child,parentProjectId:"three"}]);
      if (mode==="during" && calls().length) projects.set([root,{...other,parentProjectId:"one"}]);
      if (valid && !valid()) throw Error("Selection changed");
      if (!("remove" in action)) throw Error("Unexpected add");
      calls.update(c=>[...c,action.remove]);
      const removed=projects().find(p=>p.projectId===action.remove)!;
      projects.update(rows=>rows.filter(p=>p!==removed));
      return removed;
    }};
  return <View class="flex-1 bg-background">
    {["delete","race","during","promote","move"].map(action=><Button testID={action} onPress={()=>start(action)}>
      <Text>{action}</Text>
    </Button>)}
    <Text>{"Removed: "+(calls().join(",") || "none")}</Text>
    <Text>{"Names: "+Object.keys(store.settings().projectNames).length}</Text>
    {store.projectDialog()?<ProjectSettings store={managed}/>:null}
  </View>;
});

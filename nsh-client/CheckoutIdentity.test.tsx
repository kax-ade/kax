import { expect, test } from "nsh/test";
import { sharedProjectStore } from "./src/sharedProjects";
import { checkoutRegistration } from "./src/projects";
import type { ProjectInfo } from "./src/types";

function setup() {
  const writes:string[]=[];
  const createdAt="2026-12-01T00:00:00Z";
  const checkout={checkoutId:"c",machineId:"west",path:"C:/Work",projectId:"p",daemonProjectId:null as string|null,createdAt};
  const workspaces=[{name:"Team",workspaceId:"w",role:"owner" as const,projects:[
    {projectId:"p",workspaceId:"w",createdAt,name:"Notes",checkouts:[checkout]}]}];
  const rows:ProjectInfo[]=[
    {machineId:"east",projectId:"other",path:"C:/Work",name:"Other"},
    {machineId:"west",projectId:"docs",path:"c:/work",name:"Notes"},
  ];
  const live:typeof workspaces=JSON.parse(JSON.stringify(workspaces));
  let change=()=>{};
  const shared=sharedProjectStore({
    relayUserId:"owner",relayUrl:null,updateWorkspace:async()=>"",
    workspaceMembers:async()=>"[]",projectMembers:async()=>"[]",renameOrgProject:async()=>"",
    deleteOrgProject:async()=>"",setProjectRole:async()=>"",transferProjectOwnership:async()=>"",
    machineAccess:async()=>JSON.stringify([{machineId:"west",permission:"write"}]),
    orgTree:async()=>{change();return JSON.stringify({workspaces:live});},
    createOrgProject:async()=>"",createCheckout:async()=>"",registerFolder:()=>{},refreshSessions:()=>{},
    unregisterFolder:async (machine,id)=>{writes.push(machine+":"+id);},
    deleteCheckout:async id=>{writes.push(id);return "";},
  },()=>[{machineId:"west",name:"West",online:true,capabilities:[]}],()=>rows);
  shared.workspaces.set(workspaces);
  shared.selected.set("w");
  return {editor:shared.edit("w","p"),writes,rows,checkout,live,onRead:(fn:()=>void)=>{change=fn;}};
}

test("path-resolved removal unregisters only the binding on the selected machine",async()=>{
  const {editor,writes}=setup();
  await editor.load();
  await editor.detach("c",true);
  expect(writes.join(",")).toBe("west:docs,c");
});

test("a replaced path binding is not unregistered while confirming the relay checkout",async()=>{
  const {editor,writes,rows,onRead}=setup();
  await editor.load();
  onRead(()=>{rows[1].projectId="replacement";});
  expect(await editor.detach("c",true).catch(String)).toContain("moved");
  expect(writes.length).toBe(0);
});

test("an empty legacy id resolves like null but a missing machine or empty row id never authorizes a write",async()=>{
  const {editor,writes,rows,checkout}=setup();
  checkout.daemonProjectId="";
  expect(checkoutRegistration([{...rows[1],machineId:""}],"","C:/Work","docs")).toBe(undefined);
  await editor.load();
  expect(await editor.detach("c",true,"").catch(String)).toContain("moved");
  expect(writes.length).toBe(0);
  await editor.detach("c",true,"docs");
  expect(writes.join(",")).toBe("west:docs,c");
});

test("a moved checkout or a new duplicate registration during confirmation stops removal",async()=>{
  for (const change of ["path","registration"]) {
    const {editor,writes,rows,live,onRead}=setup();
    await editor.load();
    onRead(()=>{
      if(change==="path") live[0].projects[0].checkouts[0].path="C:/Other";
      else rows.push({...rows[1],projectId:"another"});
    });
    expect(await editor.detach("c",true,"docs").catch(String)).toContain("moved");
    expect(writes.length).toBe(0);
  }
});

test("path inference cannot unregister a folder another workspace also uses",async()=>{
  const {editor,writes,live,checkout}=setup();
  live.push({...live[0],workspaceId:"w2",projects:[{...live[0].projects[0],workspaceId:"w2",projectId:"q",
    checkouts:[{...checkout,checkoutId:"c2",projectId:"q",daemonProjectId:"docs"}]}]});
  await editor.load();
  expect(await editor.detach("c",true,"docs").catch(String)).toContain("another checkout");
  expect(writes.length).toBe(0);
});

test("a relay-only checkout can be unfiled but never unregisters a folder on a different machine",async()=>{
  const {editor,writes,rows}=setup();
  rows.pop();
  await editor.load();
  expect(await editor.detach("c",true).catch(String)).toContain("not registered");
  await editor.detach("c",false);
  expect(writes.join(",")).toBe("c");
});

test("ambiguous paths and stale row ids refuse removal before any write",async()=>{
  const {editor,writes,rows}=setup();
  await editor.load();
  expect(await editor.detach("c",true,"old").catch(String)).toContain("moved");
  rows.push({...rows[1],projectId:"duplicate"});
  expect(await editor.detach("c",true).catch(String)).toContain("not registered");
  expect(writes.length).toBe(0);
});

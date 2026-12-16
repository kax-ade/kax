import { readSectionData } from "./src/components/summary/data";
import { collectReviews } from "./src/components/summary/forge";
import { summarySections } from "./src/components/summary/sections";
import { createKaxStore } from "./src/store";
import { reviewSections } from "./src/components/summary/reviews";
import { expect, open, test } from "nsh/test";
import { gitDocument, panelText, panelUrl } from "./src/components/summary/panel";

test("summary labels reject non-leaves and links with credentials, and keep a bounded change list",()=>{
  expect(panelText({message:"summary.git",values:{returnObjects:true}},"en")).toBe("summary.git");
  expect(panelText({message:"summary.git.failed",values:{reason:"literal $&"}},"en")).toBe("Git status unavailable: literal $&");
  expect(panelUrl("https://user:secret@example.com")).toBeUndefined();
  expect(panelUrl("file:///tmp/file")).toBeUndefined();
  const files=Array.from({length:300},(_,i)=>({path:"file"+i,code:"M",staged:false,unstaged:true,untracked:false}));
  const doc=gitDocument({isRepo:true,branch:"main",files,error:null});
  expect(doc.paths.size).toBe(256);
  expect(JSON.stringify(doc.document)).toContain("256 of 300");
});

test("Git summary uses the chat machine's contribution and honors only compact outer folds",async()=>{
  const app=await open("./Panel.fixture.tsx",{platform:"windows",width:780,height:660});
  await app.press("id:disabled");
  expect(app.texts()).not.toContain("feature/summary");
  await app.press("id:blocked");
  expect(app.texts()).not.toContain("feature/summary");
  await app.press("id:compact");
  expect(app.layout("id:section-icon-library")).not.toBeNull();
  await app.press("Checkout");
  expect(app.texts()).not.toContain("feature/summary");
  await app.press("id:full");
  expect(app.texts()).toContain("feature/summary");
  expect(app.texts()).not.toContain("Checkout");
  await app.press("id:fallback");
  expect(app.layout("id:section-icon-puzzle")).not.toBeNull();
  expect(app.texts()).not.toContain("feature/summary");
  await app.press("Checkout");
  expect(app.texts()).toContain("feature/summary");
  await app.press("id:off");
  expect(app.texts()).not.toContain("feature/summary");
});

test("Summary orders installed packages and withholds session identity and writes outside their scope",()=>{
  const store=createKaxStore();
  const roster=(id:string,installedAt:string,max:string)=>({enabled:true,installed:{source:"test",installedAt},
    manifest:{id,name:id,version:"1.0.0",permissions:["panel"],contributions:[
      {kind:"panelSection",panel:"summary",id:id+".section",title:id,scope:{min:max==="session"?"session":"app",max},entry:"frame/info.html"},
      {kind:"service",id:id+".service",scope:{min:"machine",max:"machine"},methods:[{name:"status",access:"read"},
        {name:"bind",access:"write"},{name:"host.sendAgent",access:"read"}]},
    ]}});
  store.settings.update(s=>({...s,installedPlugins:["early","later","hidden","app"],disabledAppPlugins:["hidden"]}));
  store.machinePlugins.set({local:[roster("later","2026-02-01","session"),roster("hidden","","session"),
    roster("early","2026-01-01","project"),roster("app","2026-03-01","app")]});
  const offered=(writable:boolean)=>summarySections({...store,sectionHost:()=>({origin:"local",machineId:"local",writable,
    sessionId:"chat",workspacePath:"/repo",context:"test"})});
  const result=offered(false);
  expect(result.map(s=>s.title)).toEqual(["early","later","app"]);
  expect(result.map(s=>s.frame?.anchors)).toEqual([{machineId:"local",workspacePath:"/repo"},
    {machineId:"local",sessionId:"chat",workspacePath:"/repo"},{}]);
  expect(result.map(s=>s.frame?.methods.map(m=>m.name))).toEqual([["status"],["status"],[]]);
  expect(result[1]?.frame?.methods[0]?.contributionId).toBe("later.service");
  expect(result[1]?.frame?.methods[0]?.context).toEqual({machineId:"local"});
  expect(offered(true)[1]?.frame?.methods.map(m=>m.name)).toEqual(["status","bind"]);
});

test("additional compact Summary sections belong to their machine and remember their fold",async()=>{
  const app=await open("./Panel.fixture.tsx",{platform:"windows",width:850,height:860});
  await app.press("id:extra");
  const section="id:summary-example.tasks:example.tasks.info";
  expect(app.texts()).toContain("Build reports");
  await app.press(section);
  expect(app.layout(section+"-body")).toBeNull();
  await app.press("id:extra");
  expect(app.layout(section+"-body")).toBeNull();
  await app.press(section);
  expect(app.layout(section+"-body")).not.toBeNull();
  await app.press("id:relay");
  expect(app.layout(section)).toBeNull();
});

test("Git never borrows another machine's section or assumes an installation",async()=>{
  const app=await open("./Panel.fixture.tsx",{platform:"windows",width:780,height:660});
  await app.press("id:relay");
  expect(app.texts()).not.toContain("feature/summary");
  await app.press("id:disabled");
  expect(app.texts()).toContain("feature/summary");
  await app.press("id:full");
  await app.press("id:collision");
  expect(app.texts()).not.toContain("feature/summary");
  await app.press("id:relay");
  await app.press("id:missing");
  expect(app.texts()).not.toContain("feature/summary");
});

test("clean Git summary refreshes, keeps file actions and changes language",async()=>{
  const app=await open("./Panel.fixture.tsx",{platform:"windows",width:780,height:660});
  expect(app.texts()).toContain("Working tree clean");
  expect(app.texts()).toContain("feature/summary");
  await app.press("id:panel-refresh-kax.git-panel:kax.git-panel.summary-git");
  expect(app.texts()).toContain("Refreshed");
  await app.press("id:dirty");
  await app.press("Diff");
  expect(app.texts()).toContain("All files");
  await app.press("file.ts");
  expect(app.texts()).toContain("nested/file.ts");
  await app.press("id:ja");
  expect(app.texts()).toContain("未コミットの変更");
  expect(app.texts()).toContain("出力");
  expect(app.texts()).toContain("まだファイルは書き込まれていません");
  expect(app.texts()).not.toContain("Summary");
});

test("Git summary shows session commits, upstream and typed changes and opens the selected target",async()=>{
  const app=await open("./Panel.fixture.tsx",{platform:"windows",width:780,height:660});
  await app.press("id:session");
  await app.waitUntil(()=>app.texts().includes("topic/coverage"));
  expect(app.texts().join(" ")).toContain("↑2 ↓1 to origin/topic");
  expect(app.texts()).toContain("Commits by this chat");
  expect(app.texts()).toContain("+7");
  expect(app.texts()).toContain("−3");
  expect(app.texts()).toContain("binary");
  await app.press("Fix search");
  expect(app.texts()).toContain("Commit "+"a".repeat(40));
  await app.press("foo.ts");
  expect(app.texts()).toContain("src/foo.ts");
  await app.press("id:blocked");
  expect(app.texts()).not.toContain("Fix search");
});

test("Git summary binds relay replies to the chat and host and refreshes the exact diff",async()=>{
  const app=await open("./GitSession.fixture.tsx",{platform:"windows",width:850,height:760});
  await app.press("id:switch");
  await app.waitUntil(()=>app.texts().includes("current branch"));
  await app.press("id:late");
  expect(app.texts()).not.toContain("old branch");
  expect(app.texts()).not.toContain("wrong machine");
  await app.press("foo.ts");
  await app.waitUntil(()=>app.texts().some(t=>t.includes("patch worktree:src/foo.ts")));
  await app.press("Commit row");
  const commit="commit:"+"a".repeat(40);
  await app.waitUntil(()=>app.texts().some(t=>t.includes("patch "+commit)));
  await app.press("id:refresh");
  expect(app.texts()).toContain(["worktree:src/foo.ts",commit,commit].join("|"));
});

test("Git reviews merge open and historical evidence and mark a stuck cursor partial",async()=>{
  const app=await open("./GitSession.fixture.tsx",{platform:"windows",width:850,height:860});
  await app.press("id:switch");
  await app.waitUntil(()=>app.texts().includes("Opened by this session, open now"));
  expect(app.texts()).toContain("Review search");
  expect(app.texts().filter(t=>t==="#32").length).toBe(1);
  expect(app.texts()).toContain("#47");
  expect(app.texts()).toContain("Refresh problem");
  await app.hover("id:panel-help-kax.git-panel:kax.git-panel.summary-prs");
  await app.waitUntil(()=>app.texts().includes("Only this session's recent history was read for pull requests."));
});

test("Git reviews distinguish equal numbers in different repos and retain unverified references",()=>{
  const data=reviewSections({type:"vcs.remote.result",sessionId:"chat",requestId:"request",github:{owner:"org",repo:"app"},
    prs:[{number:32,title:"Review search",url:"https://github.com/org/app/pull/32"}],referencedNumbers:[4,4,9]},
    {items:[{number:32,repository:"other/app"}],ok:true,complete:true});
  expect(data.prs?.rows?.length).toBe(2);
  expect(JSON.stringify(data.prs)).not.toContain("prSourceBoth");
  expect(data.issues?.rows?.length).toBe(2);
  expect(JSON.stringify(data.issues?.notes)).toContain("referencesUnchecked");
  expect(JSON.stringify(reviewSections(undefined,{items:[],ok:false,complete:false}))).toContain("prsFailed");
});

test("Git reviews remain visible on summary failure and deduplicate repository identities",()=>{
  const reviews=reviewSections({type:"vcs.remote.result",sessionId:"chat",requestId:"request",github:{owner:"org",repo:"app"},
    prs:[{number:32,title:"Review search",url:"https://github.com/org/app/pull/32"}]},
    {items:[{number:32,repository:"ORG/App",url:"https://github.com/ORG/App/pull/32/"},
      {number:42,repository:"org/app"},{number:42,repository:"org/app",url:"https://github.com/org/app/pull/42"}],ok:true,complete:true});
  expect(reviews.prs?.rows?.length).toBe(2);
  const {document}=gitDocument({isRepo:false,branch:"",files:[],error:"failed"},"en",undefined,reviews);
  expect(JSON.stringify(document)).toContain("prSourceBoth");
  expect(JSON.stringify(document)).toContain("https://github.com/org/app/pull/42");
});

test("an open Summary, agent, loop and MCP panel follow the Chinese language switch",async()=>{
  const app=await open("./Panel.fixture.tsx",{platform:"windows",width:1050,height:860});
  await app.press("id:zh");
  expect(app.texts()).toContain("摘要");
  expect(app.texts()).toContain("产出");
  expect(app.texts()).toContain("循环");
  expect(app.texts().join(" ")).toContain("已触发 1 次");
  expect(app.texts()).toContain("3 个令牌");
  expect(app.texts()).toContain("MCP 服务器");
});

test("Git broker honors disabled contributors and keeps recorded PRs on the relay chat",async()=>{
  const app=await open("./GitSession.fixture.tsx",{platform:"windows",width:850,height:860});
  await app.press("id:switch");
  await app.waitUntil(()=>app.texts().includes("Review search"));
  await app.press("id:broker");
  await app.waitUntil(()=>app.texts().includes("Broker review"));
  expect(app.texts()).not.toContain("Wrong forge");
  expect(app.texts()).toContain("Broker issue");
  expect(app.texts()).not.toContain("Review search");
  await app.press("id:disable-forge");
  await app.waitUntil(()=>app.texts().includes("#47"));
  expect(app.texts()).not.toContain("Broker review");
  expect(app.texts()).not.toContain("Broker issue");
  expect(app.texts()).not.toContain("Review search");
  expect(app.texts()).toContain("#32");
});

test("a failed forge leaves other contributors visible without claiming recorded-only PRs are open",()=>{
  const base={pluginName:"Forge",pluginId:"example.forge",extensionId:"example.forge.reviews"};
  const report=collectReviews([{...base,status:"error",message:"offline"},{...base,status:"ready",value:{
    applies:true,requests:[{number:1,title:"Recorded",project:"o/p",instance:"github.com",provenance:{createdBySession:true}},
      {number:1,title:"Other host",project:"o/p",instance:"enterprise.example",provenance:{observedOnRemote:true}}]}}]);
  const {prs}=reviewSections(report,{items:[{repository:"o/p",number:1}],ok:true,complete:true});
  expect(prs?.rows?.map(r=>r.text)).toEqual(["Recorded","Other host"]);
  expect(prs?.rows?.map(r=>r.detail)).toEqual([{message:"summary.git.prSourceSession"},{message:"summary.git.prSourceGh"}]);
  expect(prs?.notes).toEqual([{message:"summary.git.forgeUnavailable"}]);
});

test("an exact history URL wins over a matching number on a different forge",()=>{
  const url="https://enterprise.example/org/app/pull/4";
  const reviews=collectReviews(["github","gitlab"].map((forge,i)=>({pluginId:forge,pluginName:forge,
    extensionId:forge+".reviews",status:"ready",value:{applies:true,forge,requests:[{number:4,project:"org/app",
      instance:i?"enterprise.example":"github.com",title:forge,url:i?url:"https://github.com/org/app/pull/4",
      provenance:{observedOnRemote:true}}]}})));
  const {prs}=reviewSections(reviews,{ok:true,complete:true,items:[{repository:"org/app",number:4,url}]});
  expect(prs?.rows?.map(r=>r.detail)).toEqual([{message:"summary.git.prSourceGh"},{message:"summary.git.prSourceBoth"}]);
  expect(prs?.title).toEqual({message:"summary.git.reviewsTitle"});
});

test("Summary data is limited to its bound chat, hides local paths and checks the requested permission",async()=>{
  const store=createKaxStore();
  const host={origin:"local" as const,machineId:"desk",writable:false,sessionId:"same",workspacePath:"/private/repo",context:"test"};
  const plugin={enabled:true,manifest:{id:"example.panel",name:"Test",version:"1.0.0",permissions:["panel","data:sessions"],
    contributions:[{kind:"panelSection",id:"example.panel.summary",entry:"frame/panel.html",panel:"summary",
      title:"Demo",scope:{min:"session",max:"session"}}]}};
  store.settings.update(s=>({...s,installedPlugins:["example.panel"]}));
  store.machinePlugins.set({desk:[plugin]});
  const chat={sessionId:"same",origin:"local" as const,machineId:"desk",cwd:"/private/repo",name:"Bound chat",
    vendor:"codex",status:"running",startedAt:"2026-09-03T00:00:00Z",lastSeq:0};
  store.daemonInfo.set({machineId:"desk"});
  const fixture={...store,sectionHost:()=>host,
    sectionSessions:()=>[chat,{...chat,sessionId:"other",name:"Wrong chat"},
      {...chat,origin:"relay" as const,machineId:"east",name:"Wrong machine"}]};
  const target=summarySections(fixture)[0]!.frame!;
  const read=(method:string,params:unknown)=>readSectionData(fixture,target,"frame",method,params,new AbortController().signal);
  const result=JSON.stringify(await read("plugin.data.sessions.list",{}));
  expect(result).toContain("Bound chat");
  expect(result).not.toContain("Wrong");
  expect(result).not.toContain("private");
  for(const [method,params] of [["sessions.summary",{sessionId:"other"}],["vcs.summary",{sessionId:"same"}],
    ["sessions.list",{machineId:"east"}]] as const){
    let refused=false;
    try{await read("plugin.data."+method,params);}catch{refused=true;}
    expect(refused).toBe(true);
  }
  store.settings.update(s=>({...s,disabledAppPlugins:["example.panel"]}));
  const disabled=await read("plugin.data.sessions.list",{}).then(()=>false,()=>true);
  expect(disabled).toBe(true);
});

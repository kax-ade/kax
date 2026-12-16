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

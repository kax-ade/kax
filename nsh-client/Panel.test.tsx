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

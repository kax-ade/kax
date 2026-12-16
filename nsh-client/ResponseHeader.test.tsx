import {expect,open,test} from "nsh/test";

test("response headers keep the model and effort used for each turn and report its measured duration and outcome",async()=>{
  const app=await open("./ToolRun.fixture.tsx",{platform:"windows",width:1200,height:1300});
  await app.press("id:response-history");
  await app.wait(100);
  const labels=app.texts().join(" ");
  expect(labels).toContain("Codex · old-model · high · 処理時間 8 秒");
  expect(labels).toContain("失敗");
  expect(labels).toContain("Claude · new-model · 処理時間 3 秒");
  expect(labels).toContain("キャンセル済み");
});

test("paged history reports failures and measured time before loading the tool details",async()=>{
  const app=await open("./RoundHistory.fixture.tsx",{platform:"windows",width:900,height:650});
  await app.waitFor("id:history-toggle-old");
  expect(app.texts().join(" ")).toContain("cooked for 7s");
  expect(app.texts().join(" ")).toContain("failed");
  expect(app.layout("id:history-retry-old")).toBeNull();
});

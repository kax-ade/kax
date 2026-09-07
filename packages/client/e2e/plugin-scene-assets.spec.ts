import { test, expect } from "./_fixtures.js";
import { openPluginEditor } from "./_plugin-menu.js";
import { gotoScenario } from "./_ready.js";

test("saved scene assets can be selected, isolated, grouped, restored and sent for improvement", async ({page}) => {
  await gotoScenario(page,"buddy-3d-previewer");
  await page.evaluate(()=>window.__cadreWorkbench!.buddySettled());
  await openPluginEditor(page,"3D Asset Studio");
  const frame=page.locator("[data-cadre-plugin-pane] iframe").contentFrame();
  await expect(frame.getByTestId("3d-previewer")).toHaveAttribute("data-pbr-ready","1");
  await frame.getByRole("button",{name:"Godot 场景",exact:true}).click();
  await expect(frame.getByRole("status")).toContainText("4 个场景节点");
  await frame.getByRole("checkbox",{name:"KeyChest",exact:true}).check();
  await frame.getByRole("button",{name:"单独查看",exact:true}).click();
  await expect(frame.locator(".scene-details")).toContainText("StaticBody3D");
  await frame.getByRole("textbox",{name:"资产改进要求"}).fill("增加木纹，保留开盖结构");
  await frame.getByRole("button",{name:"交给 AI 改进"}).click();
  await expect(frame.getByRole("status")).toContainText("已将资产");
  await frame.getByRole("button",{name:"取消选择"}).click();
  await frame.getByRole("checkbox",{name:"TreeTrunk",exact:true}).check();
  await frame.getByRole("checkbox",{name:"TreeCanopy",exact:true}).check();
  await frame.getByRole("textbox",{name:"资产组名称"}).fill("庭院树木");
  await frame.getByRole("button",{name:"保存资产组"}).click();
  await expect(frame.getByRole("status")).toContainText("资产组已保存");
  await frame.getByRole("button",{name:/^Refresh$|^刷新$/}).click();
  await expect(frame.getByRole("status")).toContainText("4 个场景节点");
  await frame.getByRole("combobox",{name:"已保存资产组"}).selectOption({label:"庭院树木"});
  await expect(frame.getByRole("checkbox",{name:"TreeTrunk",exact:true})).toBeChecked();
  await expect(frame.getByRole("checkbox",{name:"TreeCanopy",exact:true})).toBeChecked();
  await expect(frame.getByTestId("3d-previewer")).toHaveAttribute("data-pbr-model", ".cadre/scene-assets/fixture.glb");
  await page.screenshot({path:"screenshots/scene-assets.png"});
});

test("embedded model images decode under the shipped CSP",async({page})=>{
  await gotoScenario(page,"buddy-3d-previewer");await page.evaluate(()=>window.__cadreWorkbench!.buddySettled());await openPluginEditor(page,"3D Asset Studio");
  const frame=page.locator("[data-cadre-plugin-pane] iframe").contentFrame();
  await frame.getByRole("option").filter({hasText:"assets/models/crate.glb"}).click();
  await expect(frame.getByTestId("3d-previewer")).toHaveAttribute("data-pbr-model","assets/models/crate.glb");
  await expect(frame.getByTestId("3d-previewer")).not.toHaveAttribute("data-pbr-error",/.+/);
  const resource=await frame.locator(".pbr-stage").evaluate(async ()=>{
    const url=URL.createObjectURL(new Blob([new Uint8Array([1,2,3])]));
    try {return [...new Uint8Array(await (await fetch(url)).arrayBuffer())];} finally{URL.revokeObjectURL(url);}
  });
  expect(resource).toEqual([1,2,3]);
});

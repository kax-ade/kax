import { test, expect } from "./_fixtures.js";
import { openPluginEditor } from "./_plugin-menu.js";
import { gotoScenario } from "./_ready.js";

/**
 * Budget for a wait that spans a whole scene load: the scene list, the extracted preview and the
 * GLB drawn by PBRRender, which the cards and the status line both wait for. Alone that takes
 * 1.2-2.2 s on a developer Mac; with four workers beside it, 3.2-4.1 s - and CI's six-core runner,
 * rendering in software, went past the 5 s default on every attempt of run 41270191407 while the
 * snapshot taken a moment later shows the scene loaded. Waits for anything quicker keep the default.
 */
const SCENE_LOAD = { timeout: 20_000 };

test("a failed scene model read clears the old renderer and can be retried",async({page})=>{
  test.setTimeout(60_000);
  await gotoScenario(page,"buddy-3d-previewer");await page.evaluate(()=>window.__cadreWorkbench!.buddySettled());
  await openPluginEditor(page,"3D Asset Studio");
  const frame=page.locator("[data-cadre-plugin-pane] iframe").contentFrame();
  await expect(frame.getByTestId("3d-previewer")).toHaveAttribute("data-pbr-ready","1");
  await page.evaluate(async()=>{
    const modulePath="/src/workbench/services.ts";
    const {workbenchFileSystem}=await import(modulePath);
    const fs=workbenchFileSystem("machine-studio");const read=fs.readFileBytes.bind(fs);
    let fail=true;
    fs.readFileBytes=async(path:string)=>{if(fail && path.endsWith("/fixture.glb")){fail=false;throw new Error("test scene read failure");}return read(path);};
  });
  await frame.getByRole("button",{name:"Godot 场景",exact:true}).click();
  await expect(frame.getByRole("status")).toContainText("场景预览加载失败");
  await expect(frame.locator(".pbr-stage > canvas")).toHaveCount(0);
  await frame.locator(".pbr-stage").evaluate(stage=>stage.dispatchEvent(new CustomEvent("pbr-object-select",{detail:{path:"KeyChest",additive:false}})));
  await expect(frame.getByRole("textbox",{name:"资产改进要求"})).toBeHidden();
  await frame.getByRole("button",{name:/^Refresh$|^刷新$/}).click();
  await expect(frame.locator(".scene-card")).toHaveCount(3,SCENE_LOAD);
  await expect(frame.locator(".scene-thumbnail img").first()).toBeVisible();
});

test("asset thumbnails use real geometry without disturbing the selected preview",async({page})=>{
  test.setTimeout(60_000);
  await gotoScenario(page,"buddy-3d-previewer");await page.evaluate(()=>window.__cadreWorkbench!.buddySettled());
  await openPluginEditor(page,"3D Asset Studio");
  const frame=page.locator("[data-cadre-plugin-pane] iframe").contentFrame();
  await expect(frame.getByTestId("3d-previewer")).toHaveAttribute("data-pbr-ready","1");
  await frame.getByRole("button",{name:"Godot 场景",exact:true}).click();
  await expect(frame.locator(".scene-card")).toHaveCount(3,SCENE_LOAD);
  await expect(frame.locator(".scene-thumbnail img").first()).toBeVisible();
  await frame.locator(".scene-card").last().scrollIntoViewIfNeeded();
  await expect(frame.locator(".scene-card").last().locator("img")).toBeVisible();
  await expect(frame.getByRole("textbox",{name:"资产改进要求"})).toBeHidden();
  await frame.getByRole("button",{name:"KeyChest",exact:true}).click();
  await expect(frame.getByRole("textbox",{name:"资产改进要求"})).toBeVisible();
  // HDR loading continues after model readiness and can change lighting between captures.
  // The procedural room also cancels an in-flight HDR switch, keeping this pixel oracle static.
  await frame.locator('[data-env="room"]').click();
  await expect(frame.locator('[data-env="room"]')).toHaveAttribute("aria-pressed","true");
  const canvas=frame.locator(".pbr-stage > canvas");
  // The viewer redraws every frame with damped controls, so two equal screenshots back to back
  // prove only a pause. With no thumbnail taken at all, 2 of 12 local runs had all 20 samples taken
  // over the next two seconds differ from such a baseline -- the comparison below then fails for a
  // change the thumbnail did not make, as it did on CI. Five equal captures at least 250ms apart
  // left 16 of 16 runs with no later difference; reaching them took 3.1-5.0s locally, hence the
  // longer budget for this case.
  let before!: Buffer;
  await expect(async()=>{
    const frames=[await canvas.screenshot()];
    for(let i=0;i<4;i++){await page.waitForTimeout(250);frames.push(await canvas.screenshot());}
    expect(frames.every(frame=>frame.equals(frames[0]!))).toBe(true);
    before=frames[0]!;
  }).toPass({timeout:15000});
  const pixels=await frame.locator(".pbr-stage").evaluate(async stage=>{
    const data=(stage as HTMLElement)._pbrThumbnail!(["TreeTrunk","TreeCanopy"]);
    const image=new Image();image.src=data;await image.decode();
    const sample=document.createElement("canvas");sample.width=image.width;sample.height=image.height;
    const context=sample.getContext("2d")!;context.drawImage(image,0,0);
    const rgba=context.getImageData(0,0,image.width,image.height).data;
    let changed=0;for(let i=0;i<rgba.length;i+=4) if(rgba[i]!==rgba[0]||rgba[i+1]!==rgba[1]||rgba[i+2]!==rgba[2])changed++;
    return {width:image.width,height:image.height,changed};
  });
  expect(pixels).toMatchObject({width:192,height:144});expect(pixels.changed).toBeGreaterThan(500);
  expect((await canvas.screenshot()).equals(before)).toBe(true);
  await frame.getByRole("combobox",{name:"资产分类"}).selectOption("vegetation");
  await expect(frame.locator(".scene-card-select")).toHaveCount(2);
  await frame.getByRole("textbox",{name:"搜索场景资产"}).fill("TreeCanopy");
  await expect(frame.locator(".scene-card-select")).toHaveCount(1);
  await page.screenshot({path:"screenshots/scene-library.png"});
});

test("saved scene assets can be selected, isolated, grouped, restored and sent for improvement", async ({page}) => {
  test.setTimeout(60_000);
  await gotoScenario(page,"buddy-3d-previewer");
  await page.evaluate(()=>window.__cadreWorkbench!.buddySettled());
  await openPluginEditor(page,"3D Asset Studio");
  const frame=page.locator("[data-cadre-plugin-pane] iframe").contentFrame();
  await expect(frame.getByTestId("3d-previewer")).toHaveAttribute("data-pbr-ready","1");
  await frame.getByRole("button",{name:"Godot 场景",exact:true}).click();
  await expect(frame.getByRole("status")).toContainText("4 个场景节点",SCENE_LOAD);
  await frame.getByRole("button",{name:"KeyChest",exact:true}).click();
  await frame.locator(".scene-inspector > summary").click();
  await expect(frame.locator(".scene-details")).toContainText("StaticBody3D");
  await frame.getByRole("textbox",{name:"资产改进要求"}).fill("增加木纹，保留开盖结构");
  await frame.getByRole("button",{name:"交给 AI 改进"}).click();
  await expect(frame.getByRole("status")).toContainText("已将资产");
  await frame.getByRole("button",{name:"取消选择"}).click();
  await frame.getByRole("combobox",{name:"资产浏览方式"}).selectOption("nodes");
  await frame.getByRole("checkbox",{name:"TreeTrunk",exact:true}).check();
  await frame.getByRole("checkbox",{name:"TreeCanopy",exact:true}).check();
  await frame.getByRole("textbox",{name:"资产组名称"}).fill("庭院树木");
  await frame.getByRole("button",{name:"保存资产组"}).click();
  await expect(frame.getByRole("status")).toContainText("资产组已保存");
  await frame.getByRole("button",{name:/^Refresh$|^刷新$/}).click();
  await expect(frame.getByRole("status")).toContainText("4 个场景节点",SCENE_LOAD);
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

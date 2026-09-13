import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
test.use({locale:"zh-CN"});
test.setTimeout(90_000);

for (const theme of ["dark","light"]) test(`assets: browse, render animation, import and locate (${theme})`, async ({page}) => {
  await page.setViewportSize({width:1700,height:1100});
  await gotoScenario(page,`buddy-gear-zero-assets-${theme}`);
  const iframe=page.locator('iframe[title="资产库"]'), view=iframe.contentFrame();
  await expect(view.locator(".asset-card")).toHaveCount(5);
  expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(c=>c.startsWith("assets.detail")))).toHaveLength(0);
  await view.getByRole("button",{name:/星环引擎/}).click();
  await expect(view.locator('[data-rendered="true"] canvas').first()).toBeVisible({timeout:45000});
  await expect(view.locator(".model-stage")).toHaveAttribute("data-pbr-animated","true");
  await expect(view.locator(".pbr-render-modes")).toBeHidden();
  await expect(view.locator(".pbr-render-envs")).toBeHidden();
  for (const label of ["Auto rotate", "Exposure", "Playback speed", "Animation position", "Animation time"])
    await expect(view.getByLabel(label,{exact:true})).toBeHidden();
  await expect(view.getByRole("button",{name:"重置视角",exact:true})).toBeVisible();
  await expect(view.getByRole("button",{name:"Fullscreen",exact:true})).toBeVisible();
  await expect(view.locator(".asset-metadata")).not.toHaveAttribute("open");
  await expect(view.locator(".details dl")).toBeHidden();
  await expect(view.getByLabel("Animation clip",{exact:true}).locator("option")).toHaveText(["1 · Orbital Waltz", "2 · Gyroscope Drive"]);
  await view.getByLabel("Animation clip",{exact:true}).selectOption("1");
  await expect(view.getByLabel("Animation clip",{exact:true})).toHaveAttribute("title","Gyroscope Drive");
  await view.getByRole("button",{name:"Pause animation",exact:true}).click();
  const clock=view.getByLabel("Animation time",{exact:true});
  const paused=await clock.textContent();
  await view.getByRole("button",{name:"Play animation",exact:true}).click();
  await expect.poll(()=>clock.textContent()).not.toBe(paused);
  const canvas=view.locator('[data-rendered="true"] canvas').first();
  const bounds=await canvas.boundingBox();
  expect(bounds!.height).toBeGreaterThan(280);
  await page.mouse.move(bounds!.x+bounds!.width/2,bounds!.y+bounds!.height/2);
  await page.mouse.down();await page.mouse.move(bounds!.x+bounds!.width*.65,bounds!.y+bounds!.height*.6,{steps:8});await page.mouse.up();
  await view.getByRole("button",{name:"Pause animation",exact:true}).click();
  await iframe.screenshot({path:`screenshots/gear-zero-assets-${theme}.png`});
  await view.getByRole("button",{name:"Fullscreen",exact:true}).click();
  await expect(view.getByRole("button",{name:"Fullscreen",exact:true})).toHaveAttribute("aria-pressed","true");
  await expect.poll(async ()=>(await canvas.boundingBox())!.height).toBeGreaterThan(bounds!.height);
  await expect(view.locator(".pbr-render-modes")).toBeHidden();
  await view.getByRole("button",{name:"重置视角",exact:true}).click();
  await view.getByRole("button",{name:"Fullscreen",exact:true}).click();
  await expect(view.getByRole("button",{name:"Fullscreen",exact:true})).toHaveAttribute("aria-pressed","false");
  await expect.poll(async ()=>Math.abs((await canvas.boundingBox())!.height-bounds!.height)).toBeLessThan(2);
  await expect.poll(async ()=>(await canvas.boundingBox())!.height).toBeGreaterThan(280);
  await view.getByText("提示词与更多信息",{exact:true}).click();
  await expect(view.locator(".details dl")).toContainText("genasset_model");
  await expect(view.locator(".details .prompt")).toBeVisible();
  await view.getByText("提示词与更多信息",{exact:true}).click();
  await view.getByRole("button",{name:"↓ 导入当前项目"}).click();
  await expect(view.locator(".receipt")).toContainText("导入完成");
  await view.getByRole("button",{name:"定位文件",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>window.__gearZeroAssetsFixture!.revealed)).toContain("assets/gear-zero/genasset_model.glb");
  await view.getByRole("button",{name:"↓ 导入当前项目"}).click();
  await expect(view.locator(".receipt")).toContainText("已在项目中");
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="reveal-error";});
  await view.getByRole("button",{name:"定位文件",exact:true}).click();
  await expect(view.getByRole("alert")).toContainText("文件已移动或删除");
  await view.getByRole("button",{name:"关闭提示",exact:true}).click();
  await expect(view.locator(".receipt")).toContainText("已在项目中");
});

test("images zoom, audio plays, missing model resources retain import", async ({page})=>{
  await page.setViewportSize({width:1600,height:1100});await gotoScenario(page,"buddy-gear-zero-assets-dark");
  const view=page.frameLocator('iframe[title="资产库"]');
  await view.getByRole("button",{name:/林间精灵/}).click();
  const image=view.locator(".image-zoom img");
  await expect.poll(()=>image.evaluate(img=>(img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await view.getByRole("button",{name:"放大图片"}).click();await expect(view.locator(".preview")).toHaveClass(/zoom/);
  await view.getByRole("button",{name:/清脆提示音/}).click();
  const audio=view.locator("audio");await expect(audio).toBeVisible();
  await audio.evaluate(async el=>{await (el as HTMLAudioElement).play();});
  await expect.poll(()=>audio.evaluate(el=>(el as HTMLAudioElement).currentTime)).toBeGreaterThan(0);
  await view.getByRole("button",{name:/缺少外部资源/}).click();
  await expect(audio).toHaveCount(0);
  await expect(view.locator(".preview-fallback")).toContainText(/外部|资源/);
  await expect(view.getByRole("button",{name:"↓ 导入当前项目"})).toBeEnabled();
});

test("search states, paused imports and narrow layout",async({page})=>{
  await page.setViewportSize({width:1100,height:1000});await gotoScenario(page,"buddy-gear-zero-assets-light");
  const iframe=page.locator('iframe[title="资产库"]'),view=iframe.contentFrame();
  await iframe.evaluate(el=>{el.style.setProperty("width","390px","important");});
  await view.getByRole("textbox",{name:"搜索资产",exact:true}).fill("森林");
  await view.getByRole("button",{name:"搜索",exact:true}).click();
  await expect(view.locator(".results-heading")).toContainText("最多 20 条相关结果");
  await view.getByRole("button",{name:/林间精灵/}).click();
  await expect(view.locator(".image-zoom img")).toBeVisible();
  expect(await view.locator("main").evaluate(el=>el.scrollWidth <= el.clientWidth)).toBe(true);
  await iframe.screenshot({path:"screenshots/gear-zero-assets-narrow.png"});
  await view.getByRole("button",{name:/星环引擎/}).click();
  await expect(view.locator('[data-rendered="true"] canvas').first()).toBeVisible({timeout:45000});
  await view.getByRole("button",{name:"Pause animation",exact:true}).click();
  expect(await view.locator(".model-stage").evaluate(el=>el.scrollWidth <= el.clientWidth)).toBe(true);
  await view.locator(".inspector").screenshot({path:"screenshots/gear-zero-assets-model-narrow.png"});
  for (const mode of ["loading","empty","error","paused"]) {
    await page.evaluate(mode=>{window.__gearZeroAssetsFixture!.mode=mode;},mode);
    await view.getByRole("button",{name:"搜索",exact:true}).click();
    if(mode==="loading") {await expect(view.getByText("正在查找素材…",{exact:true})).toBeVisible();await iframe.screenshot({path:"screenshots/gear-zero-assets-loading.png"});await expect(view.getByRole("button",{name:"搜索",exact:true})).toBeEnabled();}
    if(mode==="empty") await expect(view.getByText("没有找到合适的素材")).toBeVisible();
    if(mode==="error") await expect(view.getByRole("alert")).toContainText("连接中断");
    if(mode!=="loading") await iframe.screenshot({path:`screenshots/gear-zero-assets-${mode}.png`});
  }
  await view.getByRole("button",{name:/林间精灵/}).click();
  await expect(view.getByRole("button",{name:"↓ 导入当前项目"})).toBeDisabled();
});

test("machine browsing explains project requirement",async({page})=>{
  await gotoScenario(page,"buddy-gear-zero-assets-machine");const view=page.frameLocator('iframe[title="资产库"]');
  await view.getByRole("button",{name:/林间精灵/}).click();
  await expect(view.getByText("请从目标项目打开资产库后导入。")).toBeVisible();
  await expect(view.getByRole("button",{name:"↓ 导入当前项目"})).toBeDisabled();
});


test("pagination retains thumbnails; transient status preserves preview; revocation clears it", async ({page}) => {
  await page.clock.install();
  await gotoScenario(page,"buddy-gear-zero-assets-light");
  const view=page.frameLocator('iframe[title="资产库"]');
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="paged";window.__gearZeroAssetsFixture!.calls=[];});
  await view.getByRole("button",{name:"重置",exact:true}).click();
  await expect(view.locator(".asset-card")).toHaveCount(2);
  await expect(view.locator(".card-art img")).toHaveCount(2);
  const before=await page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(c=>c.startsWith("assets.read:genasset_model:")).length);
  await view.getByRole("button",{name:"加载更多",exact:true}).click();
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await expect(view.locator(".card-art img")).toHaveCount(4);
  expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(c=>c.startsWith("assets.read:genasset_model:")).length)).toBe(before);
  await view.getByRole("button",{name:/林间精灵/}).click();
  await expect(view.locator(".image-zoom img")).toBeVisible();
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="status-error";});
  await page.clock.fastForward(16_000);
  await expect(view.getByRole("alert")).toContainText("连接暂时中断");
  await expect(view.locator(".image-zoom img")).toBeVisible();
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="normal";});
  await page.clock.fastForward(16_000);
  await expect(view.getByRole("alert")).toHaveCount(0);
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="revoked";});
  await page.clock.fastForward(16_000);
  await expect(view.locator(".inspector")).toHaveCount(0);
  await expect(view.getByRole("button",{name:"连接账号",exact:true})).toBeEnabled();
  const opened = await page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(c=>c.startsWith("view.open")).length);
  await page.clock.fastForward(31_000);
  expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(c=>c.startsWith("view.open")).length)).toBe(opened);
  await view.getByRole("button",{name:"连接账号",exact:true}).click();
  await expect(view.getByRole("button",{name:"取消连接",exact:true})).toBeVisible();
  await view.getByRole("button",{name:"取消连接",exact:true}).click();
  await expect(view.getByRole("button",{name:"连接账号",exact:true})).toBeEnabled();
  await expect(view.getByRole("button",{name:"取消连接",exact:true})).toHaveCount(0);
});

test("old environment detail cannot replace the newly selected asset", async ({page}) => {
  await gotoScenario(page,"buddy-gear-zero-assets-light");
  const view=page.frameLocator('iframe[title="资产库"]');
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.holdDetail=true;});
  await view.getByRole("button",{name:/林间精灵/}).click();
  await expect.poll(()=>page.evaluate(()=>!!window.__gearZeroAssetsFixture!.releaseDetail)).toBe(true);
  await view.getByLabel("环境",{exact:true}).selectOption("https://zero.alayalab.ai");
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.holdDetail=false;});
  await view.getByRole("button",{name:/清脆提示音/}).click();
  await expect(view.locator("audio")).toBeVisible();
  await page.evaluate(()=>window.__gearZeroAssetsFixture!.releaseDetail?.());
  await expect(view.locator(".details h2")).toHaveText("清脆提示音");
  await expect(view.locator(".image-zoom img")).toHaveCount(0);
});


test("failed view opening and a lost daemon view recover without closing the panel", async ({page}) => {
  await page.clock.install();
  await gotoScenario(page,"buddy-gear-zero-assets-light");
  const view=page.frameLocator('iframe[title="资产库"]');
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="open-error";});
  await view.getByLabel("环境",{exact:true}).selectOption("https://zero.alayalab.ai");
  await expect(view.getByRole("alert")).toContainText("本机连接暂不可用");
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="normal";});
  await view.getByRole("button",{name:"重试连接",exact:true}).click();
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="view-lost";});
  await view.getByRole("button",{name:"重置",exact:true}).click();
  await expect(view.getByRole("alert")).toContainText("视图已关闭");
  await view.getByRole("button",{name:"重试连接",exact:true}).click();
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await expect(view.getByRole("alert")).toHaveCount(0);
  const opened = await page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(call=>call.startsWith("view.open")).length);
  await view.locator(".filters select").first().selectOption("audio");
  await view.getByRole("button",{name:"搜索",exact:true}).click();
  await expect(view.locator(".asset-card")).toHaveCount(1);
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="view-lost";});
  await page.clock.fastForward(16_000);
  await expect.poll(()=>page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(call=>call.startsWith("view.open")).length)).toBeGreaterThan(opened);
  await expect(view.locator(".asset-card")).toHaveCount(1);
  await expect(view.getByRole("alert")).toHaveCount(0);
});

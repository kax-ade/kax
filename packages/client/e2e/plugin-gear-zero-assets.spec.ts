import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
// Keep the browser Chinese to prove the plugin and renderer stay English.
test.use({locale:"zh-CN"});
test.setTimeout(90_000);

test("animated skin is framed from its current pose", async ({page}) => {
  await gotoScenario(page,"buddy-gear-zero-assets-light");
  const view=page.frameLocator('iframe[title="Asset Library"]');
  await page.evaluate(() => { window.__gearZeroAssetsFixture!.mode="empty"; });
  await view.getByRole("button",{name:"Reset",exact:true}).click();
  await expect(view.locator(".asset-card")).toHaveCount(0);
  await page.evaluate(() => { window.__gearZeroAssetsFixture!.mode="skinned-model"; });
  await view.getByRole("button",{name:"Reset",exact:true}).click();
  const image=view.locator(".card-art img");
  await expect(image).toBeVisible({timeout:45000});
  const bounds=await image.evaluate(async element => {
    const image=element as HTMLImageElement; await image.decode();
    const canvas=document.createElement("canvas"); canvas.width=image.naturalWidth; canvas.height=image.naturalHeight;
    const ctx=canvas.getContext("2d")!; ctx.drawImage(image,0,0);
    const pixels=ctx.getImageData(0,0,canvas.width,canvas.height).data, xs:number[]=[], ys:number[]=[];
    for(let i=0;i<pixels.length;i+=4) if(pixels[i]>150 && pixels[i]>pixels[i+1]*1.4 && pixels[i]>pixels[i+2]*1.4) { xs.push(i/4%canvas.width); ys.push(Math.floor(i/4/canvas.width)); }
    return {count:xs.length,left:Math.min(...xs),right:Math.max(...xs),top:Math.min(...ys),bottom:Math.max(...ys)};
  });
  expect(bounds.count).toBeGreaterThan(500);
  expect(bounds.left).toBeGreaterThan(15); expect(bounds.right).toBeLessThan(305);
  expect(bounds.top).toBeGreaterThan(15); expect(bounds.bottom).toBeLessThan(225);
});

test("models without cloud previews get cached card thumbnails before selection", async ({page}) => {
  await gotoScenario(page,"buddy-gear-zero-assets-light");
  const view = page.frameLocator('iframe[title="Asset Library"]');
  const model = view.getByRole("button",{name:/星环引擎/});
  await expect.poll(() => model.locator("img").evaluateAll(images => images.some(img => (img as HTMLImageElement).naturalWidth > 0)), {timeout:45000}).toBe(true);
  expect(await model.locator("img").evaluate(img => [(img as HTMLImageElement).naturalWidth, (img as HTMLImageElement).naturalHeight])).toEqual([320,240]);
  await expect(view.getByRole("button",{name:/缺少外部资源/})).toContainText("Preview unavailable");
  await expect(view.locator(".thumbnail-stage")).toHaveCount(0);
  await model.screenshot({path:"screenshots/gear-zero-assets-generated-thumbnail.png"});
  const reads = () => page.evaluate(() => window.__gearZeroAssetsFixture!.calls.filter(c => c.startsWith("assets.read:genasset_model:")).length);
  expect(await reads()).toBe(1);
  await view.getByRole("button",{name:"Search",exact:true}).click();
  await expect(model.locator("img")).toBeVisible();
  expect(await reads()).toBe(1);
  expect(await page.evaluate(() => window.__gearZeroAssetsFixture!.calls.filter(c => c.startsWith("assets.read:genasset_missing:")).length)).toBe(1);
  await model.click();
  await expect(view.locator('[data-rendered="true"] canvas').first()).toBeVisible({timeout:45000});
});

test("cloud model thumbnails are reused and local generation pauses for the inspector", async ({page}) => {
  await gotoScenario(page,"buddy-gear-zero-assets-light");
  const view = page.frameLocator('iframe[title="Asset Library"]');
  const reset = async (mode: string) => {
    await page.evaluate(mode => { window.__gearZeroAssetsFixture!.mode = mode; }, mode);
    await view.getByRole("button",{name:"Reset",exact:true}).click();
    await expect(view.getByRole("button",{name:"Search",exact:true})).toBeEnabled();
  };
  await reset("empty");
  await expect(view.locator(".asset-card")).toHaveCount(0);
  await page.evaluate(() => { window.__gearZeroAssetsFixture!.calls = []; });
  await reset("cloud-model");
  await expect(view.getByRole("button",{name:/星环引擎/}).locator("img")).toBeVisible();
  await expect(view.getByRole("button",{name:/缺少外部资源/})).toContainText("Preview unavailable");
  const calls = await page.evaluate(() => window.__gearZeroAssetsFixture!.calls);
  expect(calls.filter(c => c.startsWith("assets.read:genasset_model:"))).toHaveLength(1);
  expect(calls).toContain("thumbnail:genasset_model");
  await reset("empty");
  await expect(view.locator(".asset-card")).toHaveCount(0);
  await page.evaluate(() => { window.__gearZeroAssetsFixture!.holdRead = true; });
  await reset("normal");
  await expect.poll(() => page.evaluate(() => !!window.__gearZeroAssetsFixture!.releaseRead)).toBe(true);
  await view.getByRole("button",{name:/林间精灵/}).click();
  await expect(view.locator(".image-zoom img")).toBeVisible();
  await view.locator("body").evaluate(body => {
    new MutationObserver(records => {
      if (records.some(r => [...r.addedNodes].some(n => n instanceof Element && n.matches(".thumbnail-stage")))) body.dataset.unexpectedThumbnail = "true";
    }).observe(body, {childList:true});
  });
  await page.evaluate(() => { const f = window.__gearZeroAssetsFixture!; f.holdRead = false; f.releaseRead!(); });
  // A later preview round-trip on the same bridge lets the released response settle.
  await view.getByRole("button",{name:/清脆提示音/}).click();
  await expect(view.locator("audio")).toHaveAttribute("src", /^blob:/);
  await expect(view.locator("body")).not.toHaveAttribute("data-unexpected-thumbnail", "true");
  await expect(view.locator(".thumbnail-stage")).toHaveCount(0);
  await expect(view.getByRole("button",{name:/星环引擎/}).locator("img")).toHaveCount(0);
  await view.getByRole("button",{name:"Close details",exact:true}).click();
  await expect(view.getByRole("button",{name:/星环引擎/}).locator("img")).toBeVisible({timeout:45000});
  await reset("empty");
  await expect(view.locator(".asset-card")).toHaveCount(0);
  await reset("read-error");
  await expect(view.getByRole("button",{name:/星环引擎/})).toContainText("Preview unavailable");
  await reset("normal");
  await expect(view.getByRole("button",{name:/星环引擎/}).locator("img")).toBeVisible({timeout:45000});
});

for (const theme of ["dark","light"]) test(`assets: browse, render animation, import and locate (${theme})`, async ({page}) => {
  await page.setViewportSize({width:1700,height:1100});
  await gotoScenario(page,`buddy-gear-zero-assets-${theme}`);
  const iframe=page.locator('iframe[title="Asset Library"]'), view=iframe.contentFrame();
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await expect(view.locator("html")).toHaveAttribute("lang", "en");
  await expect(view.getByRole("heading", {name:"Give great assets a new life."})).toBeVisible();
  expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(c=>c.startsWith("assets.detail")))).toHaveLength(0);
  await view.getByRole("button",{name:/星环引擎/}).click();
  await expect(view.locator('[data-rendered="true"] canvas').first()).toBeVisible({timeout:45000});
  await expect(view.locator(".model-stage")).toHaveAttribute("data-pbr-animated","true");
  await expect(view.locator(".pbr-render-modes")).toBeHidden();
  await expect(view.locator(".pbr-render-envs")).toBeHidden();
  for (const label of ["Auto rotate", "Exposure", "Playback speed", "Animation position", "Animation time"])
    await expect(view.getByLabel(label,{exact:true})).toBeHidden();
  await expect(view.getByRole("button",{name:"Reset view",exact:true})).toBeVisible();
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
  await view.getByRole("button",{name:"Reset view",exact:true}).click();
  await view.getByRole("button",{name:"Fullscreen",exact:true}).click();
  await expect(view.getByRole("button",{name:"Fullscreen",exact:true})).toHaveAttribute("aria-pressed","false");
  await expect.poll(async ()=>Math.abs((await canvas.boundingBox())!.height-bounds!.height)).toBeLessThan(2);
  await expect.poll(async ()=>(await canvas.boundingBox())!.height).toBeGreaterThan(280);
  await view.getByText("Prompt and details",{exact:true}).click();
  await expect(view.locator(".details dl")).toContainText("genasset_model");
  await expect(view.locator(".details .prompt")).toBeVisible();
  await view.locator(".inspector").screenshot({path:`screenshots/gear-zero-assets-metadata-${theme}.png`});
  await view.getByText("Prompt and details",{exact:true}).click();
  await view.getByRole("button",{name:"↓ Import into project"}).click();
  await expect(view.locator(".receipt")).toContainText("Import complete");
  await view.getByRole("button",{name:"Reveal file",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>window.__gearZeroAssetsFixture!.revealed)).toContain("assets/gear-zero/genasset_model.glb");
  await view.getByRole("button",{name:"↓ Import into project"}).click();
  await expect(view.locator(".receipt")).toContainText("Already in project");
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="reveal-error";});
  await view.getByRole("button",{name:"Reveal file",exact:true}).click();
  await expect(view.getByRole("alert")).toContainText("The file was moved or deleted");
  await view.getByRole("button",{name:"Dismiss",exact:true}).click();
  await expect(view.locator(".receipt")).toContainText("Already in project");
});

test("images zoom, audio plays, missing model resources retain import", async ({page})=>{
  await page.setViewportSize({width:1600,height:1100});await gotoScenario(page,"buddy-gear-zero-assets-dark");
  const view=page.frameLocator('iframe[title="Asset Library"]');
  await view.getByRole("button",{name:/林间精灵/}).click();
  const image=view.locator(".image-zoom img");
  await expect.poll(()=>image.evaluate(img=>(img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await view.getByRole("button",{name:"Zoom in"}).click();await expect(view.locator(".preview")).toHaveClass(/zoom/);
  await view.getByRole("button",{name:/清脆提示音/}).click();
  const audio=view.locator("audio");await expect(audio).toBeVisible();
  await audio.evaluate(async el=>{await (el as HTMLAudioElement).play();});
  await expect.poll(()=>audio.evaluate(el=>(el as HTMLAudioElement).currentTime)).toBeGreaterThan(0);
  await view.getByRole("button",{name:/缺少外部资源/}).click();
  await expect(audio).toHaveCount(0);
  await expect(view.locator(".preview-fallback")).toContainText(/external/);
  await expect(view.getByRole("button",{name:"↓ Import into project"})).toBeEnabled();
});

test("search states, paused imports and narrow layout",async({page})=>{
  await page.setViewportSize({width:1100,height:1000});await gotoScenario(page,"buddy-gear-zero-assets-light");
  const iframe=page.locator('iframe[title="Asset Library"]'),view=iframe.contentFrame();
  await iframe.evaluate(el=>{el.style.setProperty("width","390px","important");});
  await view.getByRole("textbox",{name:"Search assets",exact:true}).fill("森林");
  await view.getByRole("button",{name:"Search",exact:true}).click();
  await expect(view.locator(".results-heading")).toContainText("Up to 20 matches");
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
    await view.getByRole("button",{name:"Search",exact:true}).click();
    if(mode==="loading") {await expect(view.getByText("Finding assets…",{exact:true})).toBeVisible();await iframe.screenshot({path:"screenshots/gear-zero-assets-loading.png"});await expect(view.getByRole("button",{name:"Search",exact:true})).toBeEnabled();}
    if(mode==="empty") await expect(view.getByText("No matching assets")).toBeVisible();
    if(mode==="error") await expect(view.getByRole("alert")).toContainText("Unable to connect to Gear Zero");
    if(mode!=="loading") await iframe.screenshot({path:`screenshots/gear-zero-assets-${mode}.png`});
  }
  await view.getByRole("button",{name:/林间精灵/}).click();
  await expect(view.getByRole("button",{name:"↓ Import into project"})).toBeDisabled();
});

test("machine browsing explains project requirement",async({page})=>{
  await gotoScenario(page,"buddy-gear-zero-assets-machine");const view=page.frameLocator('iframe[title="Asset Library"]');
  await view.getByRole("button",{name:/林间精灵/}).click();
  await expect(view.getByText("Open the asset library from your target project to import.")).toBeVisible();
  await expect(view.getByRole("button",{name:"↓ Import into project"})).toBeDisabled();
});


test("pagination retains thumbnails; transient status preserves preview; revocation clears it", async ({page}) => {
  await page.clock.install();
  await gotoScenario(page,"buddy-gear-zero-assets-light");
  const view=page.frameLocator('iframe[title="Asset Library"]');
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="paged";window.__gearZeroAssetsFixture!.calls=[];});
  await view.getByRole("button",{name:"Reset",exact:true}).click();
  await expect(view.locator(".asset-card")).toHaveCount(2);
  await expect(view.locator(".card-art img")).toHaveCount(2);
  const before=await page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(c=>c.startsWith("assets.read:genasset_model:")).length);
  await view.getByRole("button",{name:"Load more",exact:true}).click();
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await expect(view.locator(".card-art img")).toHaveCount(3);
  expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(c=>c.startsWith("assets.read:genasset_model:")).length)).toBe(before);
  await view.getByRole("button",{name:/林间精灵/}).click();
  await expect(view.locator(".image-zoom img")).toBeVisible();
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="status-error";});
  await page.clock.fastForward(16_000);
  await expect(view.getByRole("alert")).toContainText("Unable to connect to Gear Zero");
  await expect(view.locator(".image-zoom img")).toBeVisible();
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="normal";});
  await page.clock.fastForward(16_000);
  await expect(view.getByRole("alert")).toHaveCount(0);
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="revoked";});
  await page.clock.fastForward(16_000);
  await expect(view.locator(".inspector")).toHaveCount(0);
  await expect(view.getByRole("button",{name:"Connect account",exact:true})).toBeEnabled();
  const opened = await page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(c=>c.startsWith("view.open")).length);
  await page.clock.fastForward(31_000);
  expect(await page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(c=>c.startsWith("view.open")).length)).toBe(opened);
  await view.getByRole("button",{name:"Connect account",exact:true}).click();
  await expect(view.getByRole("button",{name:"Cancel connection",exact:true})).toBeVisible();
  await view.getByRole("button",{name:"Cancel connection",exact:true}).click();
  await expect(view.getByRole("button",{name:"Connect account",exact:true})).toBeEnabled();
  await expect(view.getByRole("button",{name:"Cancel connection",exact:true})).toHaveCount(0);
});

test("old environment detail cannot replace the newly selected asset", async ({page}) => {
  await gotoScenario(page,"buddy-gear-zero-assets-light");
  const view=page.frameLocator('iframe[title="Asset Library"]');
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.holdDetail=true;});
  await view.getByRole("button",{name:/林间精灵/}).click();
  await expect.poll(()=>page.evaluate(()=>!!window.__gearZeroAssetsFixture!.releaseDetail)).toBe(true);
  await view.getByLabel("Environment",{exact:true}).selectOption("https://zero.alayalab.ai");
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
  const view=page.frameLocator('iframe[title="Asset Library"]');
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="open-error";});
  await view.getByLabel("Environment",{exact:true}).selectOption("https://zero.alayalab.ai");
  await expect(view.getByRole("alert")).toContainText("local connection unavailable");
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="normal";});
  await view.getByRole("button",{name:"Retry connection",exact:true}).click();
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="view-lost";});
  await view.getByRole("button",{name:"Reset",exact:true}).click();
  await expect(view.getByRole("alert")).toContainText("View is closed");
  await view.getByRole("button",{name:"Retry connection",exact:true}).click();
  await expect(view.locator(".asset-card")).toHaveCount(5);
  await expect(view.getByRole("alert")).toHaveCount(0);
  const opened = await page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(call=>call.startsWith("view.open")).length);
  await view.locator(".filters select").first().selectOption("audio");
  await view.getByRole("button",{name:"Search",exact:true}).click();
  await expect(view.locator(".asset-card")).toHaveCount(1);
  await expect(view.locator(".results-heading")).toContainText("1 asset");
  await expect(view.locator(".results-heading")).not.toContainText("1 assets");
  await page.evaluate(()=>{window.__gearZeroAssetsFixture!.mode="view-lost";});
  await page.clock.fastForward(16_000);
  await expect.poll(()=>page.evaluate(()=>window.__gearZeroAssetsFixture!.calls.filter(call=>call.startsWith("view.open")).length)).toBeGreaterThan(opened);
  await expect(view.locator(".asset-card")).toHaveCount(1);
  await expect(view.locator(".results-heading")).toContainText("1 asset");
  await expect(view.locator(".results-heading")).not.toContainText("1 assets");
  await expect(view.getByRole("alert")).toHaveCount(0);
});

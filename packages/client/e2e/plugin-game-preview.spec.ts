import {test,expect} from "./_fixtures.js";
import {gotoScenario} from "./_ready.js";

test("Game Preview captures a chosen revision and reloads only explicitly through its packaged frame",async({page})=>{
  const errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
  await gotoScenario(page,"buddy-game-preview");
  const iframe=page.locator('[data-cadre-plugin-pane] iframe[title="Game Preview"]'),frame=iframe.contentFrame();
  await expect(iframe).toHaveAttribute("sandbox","allow-scripts");
  await frame.getByRole("button",{name:"Inspect build",exact:true}).click();
  await expect(frame.locator(".preview-revision")).toContainText("111111111111");
  expect(await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.some(c=>c.method==="run.start"))).toBe(false);
  await frame.getByRole("button",{name:"Play",exact:true}).click();
  await expect(frame.locator(".preview-status")).toHaveText("Playing the captured build");
  await expect.poll(()=>page.evaluate(()=>window.__cadreGamePreviewFixture!.nativeCalls.some(c=>c.method==="viewport"&&c.visible))).toBe(true);
  await page.evaluate(()=>window.__cadreGamePreviewFixture!.changeSource());
  await expect(frame.locator(".preview-stale")).toBeVisible();
  await expect(frame.locator(".preview-revision")).toContainText("111111111111");
  expect(await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.filter(c=>c.method==="run.start").length)).toBe(1);
  await frame.getByRole("button",{name:"Read game state",exact:true}).click();
  await expect(frame.getByRole("textbox",{name:"Game state"})).toHaveCount(0);
  await expect(frame.locator(".preview-observation pre")).toContainText("<img src=x onerror=alert(1)>");
  await expect(frame.locator("pre img")).toHaveCount(0);
  await frame.getByRole("button",{name:"Capture game",exact:true}).click();
  await expect(frame.getByAltText("Captured game surface")).toHaveAttribute("src",/^data:image\/png;base64,/);
  await page.screenshot({path:"screenshots/game-preview-playing.png",animations:"disabled"});
  await frame.getByRole("button",{name:"Reload build",exact:true}).click();
  await expect(frame.locator(".preview-revision")).toContainText("222222222222");
  await expect.poll(()=>page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.filter(c=>c.method==="run.start").length)).toBe(2);
  const sequence=await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.filter(c=>c.method.startsWith("run.")).map(c=>c.method));
  expect(sequence.indexOf("run.stop")).toBeLessThan(sequence.lastIndexOf("run.start"));
  await frame.getByRole("button",{name:"Stop",exact:true}).click();
  await expect(frame.locator(".preview-status")).toContainText("Stopped");
  await expect.poll(()=>page.evaluate(()=>window.__cadreGamePreviewFixture!.nativeCalls.some(c=>c.method==="detach"&&c.runId==="preview-2"))).toBe(true);
  expect(errors).toEqual([]);
});

for(const width of [390,1280])test(`Game Preview exposes an honest unavailable state at ${width}px`,async({page})=>{
  await page.setViewportSize({width,height:900});
  await gotoScenario(page,"buddy-game-preview-unsupported");
  const frame=page.locator('iframe[title="Game Preview"]').contentFrame();
  await expect(frame.locator(".preview-status")).toContainText("direct connection to this Mac");
  await expect(frame.getByRole("button",{name:"Play",exact:true})).toBeDisabled();
  await expect(frame.getByRole("button",{name:"Inspect build",exact:true})).toBeDisabled();
  expect(await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.length)).toBe(0);
  await page.screenshot({path:`screenshots/game-preview-unavailable-${width}.png`,animations:"disabled"});
});

for(const theme of ["dark","light"] as const)test(`Build and preview requires its host quote and frozen capture (${theme})`,async({page})=>{
  await gotoScenario(page,"buddy-game-preview");
  await page.evaluate(theme=>window.__cadreWorkbench!.setThemeMode(theme),theme);
  const frame=page.locator('iframe[title="Game Preview"]').contentFrame();
  await frame.getByRole("button",{name:"Play",exact:true}).click();
  await expect(frame.locator(".preview-status")).toHaveText("Playing the captured build");
  await frame.getByRole("button",{name:"Build and preview",exact:true}).click();
  const dialog=page.getByRole("dialog");
  await expect(dialog.getByRole("heading",{name:"Build and preview this project?"})).toBeVisible();
  await expect(dialog).toContainText("prebuild and postbuild");
  await expect(dialog).toContainText("END OF FIXTURE BUILD SCRIPT");
  await expect(dialog.getByRole("note")).toContainText("Cadre asks before every build.");
  await expect(dialog.getByRole("button",{name:"Allow for this chat"})).toHaveCount(0);
  await expect(frame.locator(".preview-revision")).toContainText("111111111111");
  expect(await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.some(c=>c.method==="fixture.build.start"))).toBe(false);
  await page.screenshot({path:`screenshots/game-preview-build-approval-${theme}.png`,animations:"disabled"});
  await dialog.getByRole("button",{name:"Build and preview",exact:true}).click();
  await expect(frame.getByRole("log",{name:"Build output"})).toContainText("<img src=x onerror=alert(1)>");
  await expect(frame.getByRole("log").locator("img")).toHaveCount(0);
  await expect(frame.locator(".preview-revision")).toContainText("111111111111");
  await page.evaluate(()=>window.__cadreGamePreviewFixture!.completeBuild());
  await expect(frame.locator(".preview-build-message")).toContainText("Built output captured");
  await expect(frame.locator(".preview-revision")).toContainText("222222222222");
  await expect(frame.locator(".preview-status")).toHaveText("Playing the captured build");
  expect(await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.filter(c=>c.method==="fixture.build.start").length)).toBe(1);
  await page.screenshot({path:`screenshots/game-preview-built-${theme}.png`,animations:"disabled"});
});


test("a narrow build view can cancel without replacing its captured preview",async({page})=>{
  await page.setViewportSize({width:390,height:900});
  await gotoScenario(page,"buddy-game-preview");
  const frame=page.locator('iframe[title="Game Preview"]').contentFrame();
  await frame.getByRole("button",{name:"Play",exact:true}).click();
  await expect(frame.locator(".preview-status")).toHaveText("Playing the captured build");
  await frame.getByRole("button",{name:"Build and preview",exact:true}).click();
  await page.getByRole("dialog").getByRole("button",{name:"Build and preview",exact:true}).click();
  await expect(frame.getByRole("log",{name:"Build output"})).toBeVisible();
  await page.screenshot({path:"screenshots/game-preview-building-narrow.png",animations:"disabled"});
  await frame.getByRole("button",{name:"Cancel build",exact:true}).click();
  await expect(frame.locator(".preview-build-message")).toContainText("Cancellation requested");
  await expect(frame.locator(".preview-status")).toHaveText("Playing the captured build");
  await expect(frame.locator(".preview-revision")).toContainText("111111111111");
  expect(await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.some(c=>c.method==="build.finish"))).toBe(false);
});

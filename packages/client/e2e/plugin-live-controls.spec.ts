import {test,expect} from "./_fixtures.js";
import {gotoScenario} from "./_ready.js";

for(const width of [390,1280]) test(`cooperative Live controls bind explicit commands and scope confirmation at ${width}px`,async({page})=>{
  await page.setViewportSize({width,height:1000});
  await gotoScenario(page,"buddy-game-preview");
  const frame=page.locator('iframe[title="Game Preview"]').contentFrame();
  await frame.getByRole("button",{name:"Play",exact:true}).click();
  await expect(frame.locator(".preview-status")).toHaveText("Playing the captured build");
  await frame.getByRole("button",{name:"Read controls",exact:true}).click();
  await expect(frame.locator(".live-status")).toContainText("game-reported");
  await expect(frame.locator(".live-boundary")).toContainText("Timers, audio, network");
  await frame.getByRole("button",{name:"Pause simulation",exact:true}).click();
  await expect(frame.getByRole("button",{name:"Resume simulation",exact:true})).toBeVisible();
  await frame.getByRole("button",{name:"Simulation speed 4×",exact:true}).click();
  await expect(frame.getByRole("button",{name:"Simulation speed 4×",exact:true})).toHaveAttribute("aria-pressed","true");
  await frame.locator('[data-value-id="speed"]').fill("120");
  await frame.getByRole("button",{name:"Apply Movement speed",exact:true}).click();
  await expect(frame.locator('[data-value-id="speed"]')).toHaveValue("120");
  const clear=frame.getByRole("button",{name:"Reset and clear runtime saves",exact:true});
  await expect(clear).toBeDisabled();
  await expect(frame.locator(".live-clear")).toContainText("fixture-progress, scope-1");
  await expect(frame.locator(".live-clear")).toContainText("preview-1");
  await frame.locator("[data-live=confirm]").check();await expect(clear).toBeEnabled();await clear.click();
  await expect(frame.locator("[data-live=confirm]")).not.toBeChecked();
  const commands=await page.evaluate(()=>window.__cadreGamePreviewFixture!.calls.filter(call=>call.method==="game.control").map(call=>call.params));
  expect(commands.at(-1)).toMatchObject({runId:"preview-1",command:{kind:"reset",schemaRevision:"fixture-1",clearRuntimeSaves:true,saveScope:{id:"fixture-progress",revision:"scope-1"}}});
  await frame.locator(".live-controls").scrollIntoViewIfNeeded();
  await page.screenshot({path:`screenshots/live-controls-${width}.png`,animations:"disabled"});
  expect(await frame.locator(".live-controls").evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
});

test("Live controls are unavailable before play and after stopping the captured run",async({page})=>{
  await gotoScenario(page,"buddy-game-preview");const frame=page.locator('iframe[title="Game Preview"]').contentFrame();
  await expect(frame.getByRole("button",{name:"Read controls",exact:true})).toBeDisabled();
  await frame.getByRole("button",{name:"Play",exact:true}).click();await expect(frame.locator(".preview-status")).toHaveText("Playing the captured build");
  await frame.getByRole("button",{name:"Read controls",exact:true}).click();await expect(frame.getByRole("button",{name:"Pause simulation",exact:true})).toBeVisible();
  await frame.getByRole("button",{name:"Stop",exact:true}).click();await expect(frame.getByRole("button",{name:"Read controls",exact:true})).toBeDisabled();
  await expect(frame.locator("[data-live=pause]")).toHaveCount(0);
});

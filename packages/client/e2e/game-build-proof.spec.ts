import {test,expect} from "./_fixtures.js";
import {gotoScenario} from "./_ready.js";
for(const [theme,width] of [["dark",1280],["light",390]] as const) test(`native evidence and exact paid image consent render ${theme} at ${width}`,async({page})=>{
 await page.setViewportSize({width,height:1000});await gotoScenario(page,`coordinated-build-${theme}`);
 await page.getByRole("button",{name:/^Maximize (Top|Right) Pane/}).click();
 const view=page.frameLocator('iframe[title="Run Game Build"]');
 await view.getByRole("button",{name:"Improve player movement · ready-to-land",exact:true}).click();
 await expect(view.getByRole("img",{name:/Latest native game frame/})).toBeVisible();
 await expect(view.getByText("Complete rubric total unavailable because some criteria are unknown.",{exact:true})).toBeVisible();
 await expect(view.getByText("No exact captured build is currently attached in the native player.",{exact:true})).toBeVisible();
 await view.getByLabel("I authorize one paid Claude vision turn with these exact images, provider configuration, model and prompt",{exact:true}).check();
 await view.getByRole("button",{name:"Run this exact vision appraisal",exact:true}).click();
 const dialog=page.getByRole("dialog");await expect(dialog.getByRole("heading",{name:"Run this exact vision appraisal?",exact:true})).toBeVisible();
 await expect(dialog.getByRole("img",{name:"Exact target image",exact:true})).toBeVisible();await expect(dialog.getByRole("img",{name:"Exact build image",exact:true})).toBeVisible();
 await expect(dialog.getByText(/Complete frozen prompt:/)).toContainText("fixture-vision-model");
 await dialog.getByRole("button",{name:/Don.t allow|Deny|拒绝/}).click();
 await expect(dialog).toHaveCount(0);await view.getByRole("button",{name:"Refresh",exact:true}).click();await expect(view.getByText("Vision appraisal · quoted",{exact:true})).toBeVisible();
});

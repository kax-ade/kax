import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const theme of ["dark", "light"]) test(`slim export discloses captured bytes and transformed copies in ${theme}`, async ({ page }) => {
  await page.setViewportSize({ width: 1320, height: 1800 });
  await gotoScenario(page, "buddy-game-export", { query: { theme } });
  const view=page.locator('iframe[title="Game Export"]').contentFrame();
  await view.getByRole("checkbox", { name: "Slim captured output" }).check();
  await view.getByRole("button", { name: "Review output" }).click();
  await expect(view.getByText("Captured: 1,196,032 bytes · 917,504 bytes saved")).toBeVisible();
  await expect(view.getByRole("list", { name: "Optimized copies" })).toContainText("1,048,576 → 262,144 bytes");
  await expect(view.getByRole("list", { name: "Held back" })).toContainText("assets/old-tree.glb");
  await expect(view.getByRole("list", { name: "Review limits" })).toContainText("Packed Godot content is unchanged");
  const save=view.getByRole("button", { name: "Save reviewed ZIP" });await expect(save).toBeDisabled();
  await view.getByRole("checkbox", { name: "I reviewed the included and held-back entries." }).check();await expect(save).toBeEnabled();
  await page.screenshot({ path: `screenshots/slim-export-${theme}.png` });
  await view.getByRole("checkbox", { name: "Slim captured output" }).uncheck();await expect(save).toBeDisabled();
  await expect(view.getByRole("status")).toContainText("Export choices changed");
});

// A narrow plugin pane must keep its digest, paths and consent controls readable.
test("slim export report fits a narrow pane", async ({page})=>{
  await page.setViewportSize({width:720,height:1800});await gotoScenario(page,"buddy-game-export");
  const frame=page.locator('iframe[title="Game Export"]');
  await frame.evaluate(element=>{element.style.width="340px";element.style.maxWidth="100%";});
  const view=frame.contentFrame();await view.getByRole("checkbox",{name:"Slim captured output"}).check();
  await view.getByRole("button",{name:"Review output"}).click();await expect(view.getByText("Captured: 1,196,032 bytes · 917,504 bytes saved")).toBeVisible();
  const dimensions=await view.locator("body").evaluate(element=>({scroll:element.scrollWidth,width:element.clientWidth}));expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.width+1);
  await frame.screenshot({path:"screenshots/slim-export-narrow.png"});
});

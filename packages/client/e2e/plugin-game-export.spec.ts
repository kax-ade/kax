import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
test("reviews exact bytes and held-back entries before enabling save", async ({ page }) => {
  await gotoScenario(page, "buddy-game-export");
  const iframe = page.locator('iframe[title="Game Export"]');
  const view = iframe.contentFrame();
  await view.getByRole("button", { name: "Review output" }).click();
  await expect(view.getByRole("list", { name: "Included unchanged" })).toContainText("assets/forest.png");
  await expect(view.getByRole("list", { name: "Held back" })).toContainText("contents not inspected");
  await expect(view.getByText("Raw: 1,064,960 bytes · ZIP: 1,065,344 bytes")).toBeVisible();
  const save = view.getByRole("button", { name: "Save reviewed ZIP" });
  await expect(save).toBeDisabled();
  await view.getByRole("checkbox", { name: "I reviewed the included and held-back entries." }).check(); await expect(save).toBeEnabled();
  await page.screenshot({ path: "screenshots/game-export-review.png" });
  await view.getByRole("textbox").fill("missing");await expect(save).toBeDisabled();
  await view.getByRole("button", { name: "Review output" }).click();
  await expect(view.getByRole("status")).toContainText("must contain index.html");
  await expect(save).toBeDisabled();
});

test("reviews touch-transformed HTML and generated runtime without claiming unchanged bytes", async ({page}) => {
  await gotoScenario(page,"buddy-game-export");
  const view=page.locator('iframe[title="Game Export"]').contentFrame();
  await view.getByRole("textbox").fill("touch-demo");await view.getByRole("button",{name:"Review output"}).click();
  await expect(view.getByRole("list",{name:"Included files",exact:true})).toContainText("cadre-touch-controls.js");
  await expect(view.getByRole("list",{name:"Included unchanged",exact:true})).toHaveCount(0);
  await expect(view.getByRole("list",{name:"Review limits"})).toContainText("Source files are unchanged");
  await page.screenshot({path:"screenshots/touch-controls-export-review.png"});
});

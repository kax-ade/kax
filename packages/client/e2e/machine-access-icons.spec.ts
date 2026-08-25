import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **What you may do on each machine, said under its name.**
 *
 * The claim worth a browser rather than a component test is the *accessible* one. This badge is an
 * icon with no visible text beside it, so the only thing that says what it means is the name the
 * browser computes -- and an `aria-label` on a bare `span` labels an element whose implicit role is
 * `generic`, which assistive tech may drop entirely. A jsdom query for the attribute would pass in
 * that broken state; asking a real browser for `role=img` **by name** is what does not.
 *
 * The second claim is that the three states are actually distinguishable from one another on one
 * screen, which is the whole reason this replaced a red workbench notice that only ever appeared
 * for the third of them.
 *
 * Its own file rather than a case in `scenarios.spec.ts`: CI shards by file, and that one is
 * already long. Nothing here shares stored state, so it stays `fullyParallel`.
 */
test.describe("per-machine access badges", () => {
  test("names each of the three answers under its machine", async ({ page }) => {
    await gotoScenario(page, "machine-access-icons");

    // By name, not by count: three unlabelled glyphs would satisfy a count and tell a screen-reader
    // user nothing at all.
    await expect(page.getByRole("img", { name: "You can run and type here" })).toBeVisible();
    await expect(page.getByRole("img", { name: "You can watch here, but not type" })).toBeVisible();
    await expect(page.getByRole("img", { name: "You have no access to this machine" })).toBeVisible();
  });

  test("puts each badge under its own machine's name, not beside another's", async ({ page }) => {
    await gotoScenario(page, "machine-access-icons");

    // The badge is only ever right about *a machine*, so a fixture with three of them has to pin
    // which one each belongs to. Geometry is the honest test: the icon sits on the line below its
    // heading, above the next machine's.
    const laptop = page.getByRole("heading", { name: /Travel Laptop/ });
    const lab = page.getByRole("heading", { name: /Offline Lab Box/ });
    const readIcon = page.getByRole("img", { name: "You can watch here, but not type" });

    const [laptopBox, labBox, iconBox] = await Promise.all([
      laptop.boundingBox(), lab.boundingBox(), readIcon.boundingBox(),
    ]);
    expect(laptopBox && labBox && iconBox).toBeTruthy();
    expect(iconBox!.y).toBeGreaterThan(laptopBox!.y);
    expect(iconBox!.y).toBeLessThan(labBox!.y);
  });
});

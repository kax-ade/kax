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

/**
 * **The machines you cannot use are on the list, and say so.**
 *
 * A browser rather than a component test for the same reason as above and one more: the claim is
 * about *pixels* -- that an online machine you may not touch is not painted the colour of one you
 * can -- and the class that decides it resolves through Tailwind and the theme, neither of which
 * exists under jsdom. `bg-ok` and `bg-destructive` are two class names there and two computed colours
 * here, and only the second is what a reader sees.
 */
test.describe("machines you cannot use", () => {
  test("keeps them on the list, badged, and red however live they are", async ({ page }) => {
    await gotoScenario(page, "machine-no-access");

    const chats = page.getByLabel("chats", { exact: true });
    // Neither is hidden, and the one you *can* use is still there to compare against.
    await expect(chats.getByRole("heading", { name: /Studio Workstation/ })).toBeVisible();
    await expect(chats.getByRole("heading", { name: /Shared Build Box/ })).toBeVisible();
    await expect(chats.getByText("no access")).toHaveCount(2);

    /*
      The dot's own sentence, which is the accessible half of the colour. `exact` is load-bearing:
      `getByRole`'s name option is a *substring* match by default, so without it this also matches the
      permission glyph on the line below ("You have no access to this machine") and counts four.
    */
    await expect(page.getByRole("img", { name: "no access to this machine", exact: true })).toHaveCount(1);
    // The refused machine that is *also* down says both, because the red swatch can only carry one.
    await expect(page.getByRole("img", { name: "no access to this machine, and it is offline", exact: true })).toHaveCount(1);

    // And the colour itself. Shared Build Box is *online* -- the state that used to draw green.
    const colour = async (name: string) =>
      page.getByRole("img", { name, exact: true }).first().evaluate((el) => getComputedStyle(el).backgroundColor);
    const refused = await colour("no access to this machine");
    const reachable = await colour("machine online");
    expect(refused).not.toBe(reachable);
  });

  /**
   * The checkout on a machine the roster never named. It used to be dropped entirely - the tree said
   * the project lived somewhere and the sidebar showed nowhere - so what is pinned is that the row
   * exists and carries the id, the only name anything has for it.
   */
  test("lists a checkout's machine under its id when there is no name to show", async ({ page }) => {
    await gotoScenario(page, "machine-no-access");
    const chats = page.getByLabel("chats", { exact: true });
    await expect(chats.getByRole("heading", { name: /machine-elsewhere/i })).toBeVisible();
    // No offer to spawn there: nothing can confirm the machine, which is what `known: false` means.
    await expect(chats.getByRole("button", { name: "new chat on machine-elsewhere" })).toBeDisabled();
  });
});

/**
 * Machine settings on a box the relay only lets you read.
 *
 * The browser's contribution is `disabled` as the *platform* computes it: a `<button disabled>` is
 * not focusable and does not fire, and `toBeDisabled` asks the accessibility tree rather than the
 * attribute -- which is the difference between a control that cannot be used and one that merely
 * looks grey.
 */
test("machine settings are read-only when the relay says read", async ({ page }) => {
  await gotoScenario(page, "machine-settings-read-only");

  await expect(page.getByText("Your access to this machine is read-only, so its settings cannot be changed here.")).toBeVisible();
  await expect(page.getByLabel("stop tracking C:/work/cadre")).toBeDisabled();
  await expect(page.getByLabel("register D:/scratch/api")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Browse…" })).toBeDisabled();
});

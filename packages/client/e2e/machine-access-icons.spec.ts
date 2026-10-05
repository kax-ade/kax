import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/** The switcher's trigger, which is where a machine's name and its access mark now live. */
const SWITCHER = "Switch machine";

/** Point the sidebar at one machine, by the name the switcher's menu gives it. */
async function selectMachine(page: Page, name: string): Promise<void> {
  await page.getByLabel(SWITCHER).click();
  await expect(page.getByRole("menu").first()).toBeVisible();
  await page.getByRole("menuitemradio", { name: `show ${name}`, exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByLabel(SWITCHER)).toContainText(name);
}

/**
 * **What you may do on the machine you are looking at, said on the switcher that names it.**
 *
 * The badge moved with the machine (design 2026-09-12). It used to sit on each machine's own `<h3>`,
 * one per row, because the chat list *was* the roster; the roster is a menu now and the machine is a
 * single-select scope, so there is one mark on screen and it belongs to the one machine in scope --
 * on the trigger, in front of its name, which is where it was in front of the row's.
 *
 * The claim worth a browser rather than a component test is still the *accessible* one. This badge is
 * an icon with no visible text beside it, so the only thing that says what it means is the name the
 * browser computes -- and an `aria-label` on a bare `span` labels an element whose implicit role is
 * `generic`, which assistive tech may drop entirely. A jsdom query for the attribute would pass in
 * that broken state; asking a real browser for `role=img` **by name** is what does not.
 *
 * The second claim is that the three states are distinguishable from one another, which is the whole
 * reason this replaced a red workbench notice that only ever appeared for the third of them. What
 * changed is that they are no longer distinguishable *at a glance*: one machine is in scope at a
 * time, so this walks the switcher through all three rather than reading three rows off one screen.
 * That is a real cost of the inversion and it is stated here rather than hidden by an assertion that
 * only ever looks at one of them.
 *
 * Its own file rather than a case in `scenarios.spec.ts`: CI shards by file, and that one is already
 * long. Each case picks its own machine from a fresh page, so it stays `fullyParallel`.
 */
test.describe("per-machine access badges", () => {
  const WRITE = "You can run and type here";
  const READ = "You can watch here, but not type";
  const NONE = "You have no access to this machine";

  test("names each of the three answers, one machine at a time", async ({ page }) => {
    await gotoScenario(page, "machine-access-icons");
    const trigger = page.getByLabel(SWITCHER);

    // By name, not by count: an unlabelled glyph would satisfy a count and tell a screen-reader user
    // nothing at all. Studio is the machine the switcher lands on, so this one costs no click.
    await expect(trigger.getByRole("img", { name: WRITE, exact: true })).toBeVisible();

    await selectMachine(page, "Travel Laptop");
    await expect(trigger.getByRole("img", { name: READ, exact: true })).toBeVisible();

    await selectMachine(page, "Offline Lab Box");
    await expect(trigger.getByRole("img", { name: NONE, exact: true })).toBeVisible();
  });

  /**
   * The mark is about **the machine in scope**, and nothing else on screen wears one.
   *
   * The old version of this claim was containment -- the glyph is a descendant of exactly one of
   * three headings -- because there were three machines drawn at once and a glyph could drift onto a
   * neighbour's row. There is one machine now, so the equivalent failure is a mark that goes *stale*:
   * kept from the machine you switched away from, which would confidently describe your access to a
   * box you are no longer looking at. So the assertion is exclusivity, both ways round.
   */
  test("puts the mark on the machine in scope, and no other mark anywhere", async ({ page }) => {
    await gotoScenario(page, "machine-access-icons");
    const trigger = page.getByLabel(SWITCHER);

    await selectMachine(page, "Travel Laptop");
    await expect(trigger.getByRole("img", { name: READ, exact: true })).toHaveCount(1);
    // The other two answers are the previous selection's and the next one's; neither is on screen.
    await expect(page.getByRole("img", { name: WRITE, exact: true })).toHaveCount(0);
    await expect(page.getByRole("img", { name: NONE, exact: true })).toHaveCount(0);

    // ...and it is genuinely on that line rather than merely nested in its markup: the glyph's box
    // sits inside the trigger's, which is what "in front of the name" means to a reader.
    const [triggerBox, iconBox] = await Promise.all([
      trigger.boundingBox(),
      trigger.getByRole("img", { name: READ, exact: true }).boundingBox(),
    ]);
    expect(triggerBox && iconBox).toBeTruthy();
    expect(iconBox!.y).toBeGreaterThanOrEqual(triggerBox!.y - 0.5);
    expect(iconBox!.y + iconBox!.height).toBeLessThanOrEqual(triggerBox!.y + triggerBox!.height + 0.5);
    // In front of the name, not after it: a mark qualifying a name has to be reached before it.
    const nameBox = await trigger.locator("span.truncate").first().boundingBox();
    expect(nameBox).not.toBeNull();
    expect(iconBox!.x).toBeLessThan(nameBox!.x);
  });

  /**
   * `none` is the loud one, because it inherited the job of the red `NO ACCESS` badge the row dropped
   * for width. A browser rather than a component test because the class resolves through Tailwind and
   * the theme: `text-destructive` is a class name in jsdom and a colour here, and only the colour is
   * what a reader sees.
   *
   * `read` is asserted *not* red in the same breath -- a smaller permission is not a fault, and
   * painting it as one would say the machine is broken when it is working exactly as shared.
   *
   * Three navigations rather than three locators, since only one machine is in scope at a time. The
   * comparison is the assertion either way: an absolute colour would pin the theme rather than the
   * rule.
   */
  test("paints no-access red, and read-only not", async ({ page }) => {
    await gotoScenario(page, "machine-access-icons");
    const trigger = page.getByLabel(SWITCHER);
    const ink = async (name: string) =>
      trigger.getByRole("img", { name, exact: true }).evaluate((el) => getComputedStyle(el).color);

    const writable = await ink(WRITE);
    await selectMachine(page, "Travel Laptop");
    const readOnly = await ink(READ);
    await selectMachine(page, "Offline Lab Box");
    const refused = await ink(NONE);

    expect(refused).not.toBe(readOnly);
    expect(readOnly).toBe(writable);
  });
});

/**
 * **The machines you cannot use are on the list, and picking one says so.**
 *
 * The list is the switcher's menu now. That splits what used to be one screen into two moments, and
 * the split is worth stating plainly: the menu says which machines exist and whether each is
 * reachable, and the trigger says what you may do on the one you chose. A machine you may not touch
 * is therefore no longer *marked as refused in the list itself* -- the roster rows carry liveness
 * only. Nothing here pretends otherwise; what is asserted is that such a machine is still offered,
 * still selectable, and answers honestly the moment it is selected.
 *
 * A browser rather than a component test for the same accessibility reason as above and one more: the
 * claim is about *pixels* -- that a machine you may not touch is not painted the colour of one you
 * can -- and the class that decides it resolves through Tailwind and the theme, neither of which
 * exists under jsdom.
 */
test.describe("machines you cannot use", () => {
  test("lists every machine with its liveness, refused or not", async ({ page }) => {
    await gotoScenario(page, "machine-no-access");

    await page.getByLabel(SWITCHER).click();
    const menu = page.getByRole("menu").first();
    await expect(menu).toBeVisible();

    /*
      Neither refused machine is hidden, and the one you *can* use is still there to compare against.
      The `⋯ is not in this workspace's machine list` row is here too: a checkout on a machine the
      roster never named used to be dropped entirely -- the tree said the project lived somewhere and
      the sidebar showed nowhere.
    */
    for (const name of ["Studio Workstation", "Shared Build Box", "Offline Lab Box", "machine-elsewhere"]) {
      await expect(menu.getByRole("menuitemradio", { name: `show ${name}`, exact: true })).toBeVisible();
    }

    /*
      **Liveness is a word per row now, not a dot** (design 2026-09-02, then 2026-09-12). The row used
      to lead with a coloured swatch whose whole sentence was "no access to this machine, and it is
      offline" -- one 6px circle carrying two answers because there was only one circle to carry them.
      The session rows an indent below draw the same circle in the same green for whether a *chat* is
      running, so the column answered two unrelated questions and never said which. It became an
      ONLINE/OFFLINE heading over a roster; with the roster in a menu it is a word on each row.
    */
    await expect(menu.getByRole("menuitemradio", { name: "show Shared Build Box", exact: true })).toContainText("online");
    await expect(menu.getByRole("menuitemradio", { name: "show Offline Lab Box", exact: true })).toContainText("offline");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    /*
      And no liveness mark survives in the chat list, under any of the sentences it used to say.
      Asserting the menu's words alone would stay green if a dot came back beside them, which is the
      whole regression -- two marks for two questions is what the categories were built to end.
    */
    const chats = page.getByLabel("chats", { exact: true });
    for (const name of ["machine online", "machine offline", "liveness unknown"]) {
      await expect(chats.getByRole("img", { name, exact: true })).toHaveCount(0);
    }
  });

  /**
   * Refused *and* reachable, which is the pair the one red swatch could never show at once: the menu
   * row says `online` and the trigger says you may not type there. `Shared Build Box` is the ordinary
   * shape of a machine somebody else owns -- it is running, because they are working on it -- and
   * painting the dot from liveness alone drew it the same green as the box you are typing into.
   */
  test("says online and no-access about the same machine", async ({ page }) => {
    await gotoScenario(page, "machine-no-access");

    await selectMachine(page, "Shared Build Box");
    const trigger = page.getByLabel(SWITCHER);
    await expect(trigger.getByRole("img", { name: "You have no access to this machine", exact: true })).toBeVisible();

    await trigger.click();
    await expect(page.getByRole("menuitemradio", { name: "show Shared Build Box", exact: true })).toContainText("online");
  });

  /**
   * The checkout on a machine the roster never named. It used to be dropped entirely - the tree said
   * the project lived somewhere and the sidebar showed nowhere - so what is pinned is that the
   * machine can be *selected*, and that it carries the id, the only name anything has for it.
   */
  test("names a checkout's machine by its id, and refuses to spawn there", async ({ page }) => {
    await gotoScenario(page, "machine-no-access");

    await selectMachine(page, "machine-elsewhere");
    /*
      No offer to spawn there: nothing can confirm the machine, which is what `known: false` means.
      Refused, and refused *reachably* -- `aria-disabled` rather than the native `disabled` the `+`
      once used, because a disabled button leaves the focus order, which would make the sentence
      explaining the refusal the one thing on screen nobody could get to.

      By label rather than through `_newChat.ts`: the `+` is beside the switcher now, one per window
      rather than one per machine row, so the machine's name in the label is the *selection* rather
      than a way of picking a row out of several.
    */
    const refused = page.getByLabel("new chat on machine-elsewhere");
    /*
      Reachable, stated the way only a browser can: the native `disabled` attribute is absent, so the
      button is still in the focus order and the sentence explaining the refusal can actually be
      read. `toBeEnabled` is no use here -- it asks the accessibility tree, where `aria-disabled` is
      exactly what we *want* to be true.
    */
    expect(await refused.evaluate((el: HTMLButtonElement) => el.disabled)).toBe(false);
    await refused.focus();
    await expect(refused).toBeFocused();
    await expect(refused).toHaveAttribute("aria-disabled", "true");
    // The reason, said to the ear as the row's description (and shown to the eye as its tooltip).
    await expect(refused).toHaveAccessibleDescription("machine-elsewhere is not in this workspace's machine list");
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
  await expect(page.getByRole("button", { name: "Browse…" })).toBeDisabled();
  // The detected list is behind this button now, so it is the control that carries the gate.
  await expect(page.getByRole("button", { name: "Select from detected…" })).toBeDisabled();
});

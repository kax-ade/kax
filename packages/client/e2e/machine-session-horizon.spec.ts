import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **The view controls in the machine switcher's menu, and the rows they govern.**
 *
 * The controls have moved once more (design 2026-09-12). They were a second line under the machine
 * name, then that row's `...`, then its *context* menu -- and now there is no machine row at all: the
 * machine is the sidebar's top selector, so the one control that knows which machine `sort`,
 * `window` and `groupBy` apply to is the switcher, and that is where they live.
 *
 * The hook, the persistence and the filter each have their own unit coverage; what is only true in a
 * browser is the pair of things below. The first is that the controls are *reachable* -- they live
 * inside a Radix dropdown, which in jsdom is a shimmed approximation and in Chromium is a real
 * popover with real focus management, and a control nobody can open is a control that does not
 * exist. That gap is not hypothetical here: written first as a submenu, these received no events at
 * all under jsdom, which is why they are drawn flat. The second is that they **do not dismiss the
 * menu** -- they are `menuitemradio`s whose selection is prevented, so a reader can set the
 * grouping and then the horizon without the menu closing between them; a Radix menu closing on
 * select is the default this deliberately overrides.
 *
 * What is *not* asserted here any more is the pair of `aria-label`s the two groups used to carry. On
 * the second line, in the `...` menu and on the settings page there was no visible text saying what
 * either group was for, so the computed name was the whole of the answer; in this menu each group
 * sits under a visible `Sort by` / `Show` label. `e2e/machine-settings-view.spec.ts` still pins the
 * labelled `radiogroup`s on the settings page, which is where that claim now lives alone.
 *
 * Not `serial`, and not because nothing here is stored -- the choice is very much persisted. Every
 * case navigates to the scenario, and `createScenarioContext` clears `machineSessionViews` on the
 * way in, precisely so the gallery's shared origin cannot carry one case's choice into the next.
 *
 * Its own file rather than a case in `scenarios.spec.ts`, which CI already shards as one worker.
 */
test.describe("machine session horizon", () => {
  /** The switcher's trigger: the one way into the machine's view controls. */
  const SWITCHER = "Switch machine";

  async function openMenu(page: Page): Promise<void> {
    await page.getByLabel(SWITCHER).click();
    await expect(page.getByRole("menu").first()).toBeVisible();
  }

  async function closeMenu(page: Page): Promise<void> {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
  }

  /**
   * Pick one of the flat radio options, and assert the menu **stays**.
   *
   * The old helper waited for the menu to take itself away, which was the Radix default for a
   * `menuitemradio`. These are not menu items: a setting's current value is not a command, and three
   * settings that each dismissed the menu would make changing two of them a matter of reopening it
   * in between. So the wait is inverted, and it is the assertion.
   */
  async function choose(page: Page, option: string): Promise<void> {
    const radio = page.getByRole("menuitemradio", { name: option, exact: true });
    await radio.click();
    await expect(radio).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("menu").first()).toBeVisible();
    await closeMenu(page);
  }

  test("trims a months-old machine to the last week, and names the cut", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    /*
      All three current answers are readable the moment the menu opens, with no hover and no second
      click. That is the property the old second line had for free and the reason these are flat
      rather than behind a submenu -- so it is asserted here rather than left to the unit suite.
    */
    await openMenu(page);
    const menu = page.getByRole("menu").first();
    await expect(menu.getByRole("menuitemradio", { name: "Last 7 days", exact: true })).toHaveAttribute("aria-checked", "true");
    await expect(menu.getByRole("menuitemradio", { name: "Last response", exact: true })).toHaveAttribute("aria-checked", "true");
    await expect(menu.getByRole("menuitemradio", { name: "Project", exact: true })).toHaveAttribute("aria-checked", "true");
    // ...and each group says what it is for, in text this time rather than in a computed name.
    await expect(menu.getByText("Sort by", { exact: true })).toBeVisible();
    await expect(menu.getByText("Show", { exact: true })).toBeVisible();
    await closeMenu(page);

    await expect(page.getByRole("button", { name: /^open session Fix the transport race/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^open session Port the shell subsystem/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toHaveCount(0);
  });

  test("reaches back one step at a time as the horizon widens", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    await openMenu(page);
    await choose(page, "Last month");

    // Nine days in: inside a month, outside a week. The step is visible rather than a jump to all.
    await expect(page.getByRole("button", { name: /^open session Port the shell subsystem/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toHaveCount(0);

    await openMenu(page);
    await choose(page, "All time");

    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toBeVisible();
  });

  /**
   * The horizon is measured on last response under either order, so switching the sort reorders the
   * list without changing which sessions are in it. Asserted because the alternative -- a window
   * that follows whichever key is sorted on -- makes the two controls interfere in a way nothing on
   * screen explains.
   *
   * Counted on `^open session `, which anchors on the row itself: every row also carries a
   * `more actions for ...` trigger whose name contains the same title, so a bare title regex would
   * match twice per row.
   */
  test("reorders without changing membership when the sort changes", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    const rows = page.getByRole("button", { name: /^open session / });
    const before = await rows.count();
    expect(before).toBeGreaterThan(0);

    await openMenu(page);
    await choose(page, "Date created");

    await openMenu(page);
    await expect(page.getByRole("menuitemradio", { name: "Date created", exact: true })).toHaveAttribute("aria-checked", "true");
    await closeMenu(page);

    await expect(rows).toHaveCount(before);
  });

  /**
   * A machine whose every session predates the horizon would otherwise read as a machine nobody has
   * used -- there is no count beside its name to contradict it, and the switcher's trigger says only
   * which machine you are looking at.
   *
   * Reached by **switching to it**, which is the other half of what this file now covers: the
   * sentence and the widen-the-window button are drawn once for the list rather than once per
   * machine, so they are only ever about the machine in scope.
   */
  test("says why a machine its own default emptied is empty, and widens in one click", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");

    await openMenu(page);
    await page.getByRole("menuitemradio", { name: "show Travel Laptop" }).click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByLabel(SWITCHER)).toContainText("Travel Laptop");

    await expect(page.getByText("No sessions in the last 7 days")).toBeVisible();
    await expect(page.getByRole("button", { name: /^open session Port the CLI smoke test/ })).toHaveCount(0);

    await page.getByRole("button", { name: "Show all" }).click();

    await expect(page.getByRole("button", { name: /^open session Port the CLI smoke test/ })).toBeVisible();
    await expect(page.getByText("No sessions in the last 7 days")).toHaveCount(0);
  });

  /**
   * **The keyboard route in, asserted in a browser rather than assumed.**
   *
   * This replaces the <kbd>Shift+F10</kbd> case, whose subject is gone: the controls used to hang off
   * a menu with *no trigger at all*, reachable only because browsers fire `contextmenu` for the
   * <kbd>Menu</kbd> key at whatever has focus. There is an ordinary trigger now, so the claim worth
   * keeping is the one that survived the move -- that the sort and the horizon are not mouse-only.
   *
   * Both halves are things jsdom cannot answer. A unit test dispatching its own events assumes the
   * very thing in question: whether the menu's arrow-key order reaches the option at all, and whether
   * <kbd>Enter</kbd> on it chooses without closing the menu. Escape is the second half: Radix returns focus
   * to the trigger, and a reader who opened the menu and closed it must find their next Tab resuming
   * from the sidebar rather than from `<body>`, which is where sequential navigation restarts.
   */
  test("opens, changes the horizon and closes, all from the keyboard", async ({ page }) => {
    await gotoScenario(page, "sidebar-session-horizon");
    const trigger = page.getByLabel(SWITCHER);
    await trigger.focus();
    await expect(trigger).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu").first()).toBeVisible();

    // Reached with the arrow keys, as a keyboard user reaches it - not with a script's `.focus()`,
    // which is how the old inline radios passed this test while no keyboard could get to them.
    const allTime = page.getByRole("menuitemradio", { name: "All time", exact: true });
    for (let step = 0; step < 30; step += 1) {
      if (await allTime.evaluate((element) => element === document.activeElement)) break;
      await page.keyboard.press("ArrowDown");
    }
    await expect(allTime).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(allTime).toHaveAttribute("aria-checked", "true");

    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // ...and the choice made from the keyboard is the one the list is drawn to.
    await expect(page.getByRole("button", { name: /^open session Stand the daemon up/ })).toBeVisible();
  });
});

/** The shared REUI picker over the daemon protocol, including real focus and layout. */
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

const ROW = '[role="treeitem"]';
const LABEL = ".cadre-path-label";

/** Directory loading and revealing ancestors finish before the picker is ready. */
async function openedOnHome(page: import("@playwright/test").Page) {
  await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u", { timeout: 20_000 });
}

test.describe("path picker", () => {
  for (const width of [390, 1280]) {
    for (const mode of ["light", "dark"]) {
      test(`compact REUI tree fits at ${width}px in ${mode} mode`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await gotoScenario(page, "path-picker-file", { query: { mode } });
        const tree = page.getByRole("tree");
        await expect(tree).toHaveAttribute("data-slot", "tree");
        const row = tree.getByRole("treeitem", { name: "notes.txt" });
        await row.click();
        await expect(row).toHaveAttribute("aria-selected", "true");
        expect((await row.boundingBox())!.height).toBe(26);
        const dialog = page.getByRole("dialog");
        expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        await page.screenshot({ path: test.info().outputPath(`file-tree-${mode}-${width}.png`) });
      });
    }
  }
  test("opens on the initial path, revealed through its ancestors and expanded", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    // The chain down from the root, then `/home/u`'s own entries: a tree reveals a path by expanding
    // every ancestor, which is what makes those intermediate directories real traffic.
    // `notes.txt` is absent: this is a directory picker, and it lists only what it can return.
    await expect(page.locator(LABEL)).toHaveText(["/", "home", "u", "code", "empty", "hidden"]);
  });

  test("dotted entries are not listed, and there is no switch that lists them", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    // Both the dot-directory and the dot-file in `/home/u`, absent from the rows above.
    await expect(page.locator(LABEL).filter({ hasText: ".dotdir" })).toHaveCount(0);
    await expect(page.locator(LABEL).filter({ hasText: ".dotcfg" })).toHaveCount(0);
    // The `dotfiles` checkbox is gone: browsing to a hidden folder was all it did once files stopped
    // being listed, and naming one in the field does that without a permanent control in the header.
    await expect(page.getByLabel("show dotfiles")).toHaveCount(0);
  });

  test("a file is not listed at all while choosing a directory", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    /*
      `/home/u/notes.txt` is in the fixture and is not on screen. It used to render as an inert row,
      which meant a folder of a hundred files showed a hundred rows that existed only to be refused
      -- and the keyboard had to step over every one of them to reach the subdirectory beside them.
      A directory picker can only ever return a folder, so a file is not a dimmed choice: it is not a
      choice.
    */
    await expect(page.locator(ROW).filter({ hasText: "notes.txt" })).toHaveCount(0);
    await expect(page.getByRole("treeitem").filter({ has: page.locator('[aria-disabled="true"]') })).toHaveCount(0);
  });

  test("a typed path is revealed, expanded and selected", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    // The point of the field: `/home/u/code` without expanding a thing. Enter is the gesture.
    await page.getByTestId("path-input").fill("/home/u/code");
    await page.keyboard.press("Enter");

    await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u/code");
    // Revealed *and* expanded, exactly as `initialPath` arrives: the reason to go somewhere is to
    // choose something at or under it.
    await expect(page.locator(LABEL).filter({ hasText: "cadre" })).toHaveCount(1);
    // Focus followed, so the keyboard carries on from where the field put you.
    await page.keyboard.press("ArrowDown");
    await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u/code/cadre");
  });

  test("the Go button does what Enter does", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    // Disabled while there is nothing to go to, so the button never offers a no-op.
    await page.getByTestId("path-input").fill("");
    await expect(page.getByRole("button", { name: "Go" })).toBeDisabled();

    await page.getByTestId("path-input").fill("/home/u/empty");
    await page.getByRole("button", { name: "Go" }).click();
    await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u/empty");
  });

  test("a typed path that is not there is named, and the tree stays put", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    await page.getByTestId("path-input").fill("/home/u/nowhere");
    await page.keyboard.press("Enter");

    const alert = page.getByRole("alert");
    await expect(alert).toContainText("/home/u/nowhere");
    await expect(alert).toContainText("no such folder on this machine");
    // The walk stops at the last real ancestor rather than clearing the choice: what you had is
    // still what `Select` takes, so a typo costs nothing.
    await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u");
  });

  test("a typed path reaches a hidden folder without the dotfile toggle", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    /*
      `.dotdir` is filtered out of the listing, and the reveal walks that same listing -- so asking
      for a path *through* a hidden folder used to end in "no such folder on this machine" for a
      folder that plainly exists. A path you typed is not a browse: you have named the thing, so the
      filter that hides what you did not ask for has nothing left to say about it.
    */
    await page.getByTestId("path-input").fill("/home/u/.dotdir");
    await page.keyboard.press("Enter");

    await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u/.dotdir");
    // Shown once revealed, so the selection is not a row the user cannot see.
    await expect(page.locator(LABEL).filter({ hasText: ".dotdir" })).toHaveCount(1);
    // And only the one asked for: the dotfile *file* beside it is still filtered.
    await expect(page.locator(LABEL).filter({ hasText: ".dotcfg" })).toHaveCount(0);
  });

  test("the field follows the selection, and is editable from there", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    await expect(page.getByTestId("path-input")).toHaveValue("/home/u");
    await page.locator(ROW).filter({ hasText: "code" }).click();
    // A path bar that went stale on a click would name a folder `Select` is not taking.
    await expect(page.getByTestId("path-input")).toHaveValue("/home/u/code");
  });

  test("clicking a folder selects it rather than navigating into it", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    await page.locator(ROW).filter({ hasText: "code" }).click();
    // The whole point of the rewrite: the folder you click is the folder you get, and the footer says
    // so before you commit to it. The flat list navigated instead, and `Select` then took wherever
    // you had ended up.
    await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u/code");
    await expect(page.locator(LABEL)).toContainText(["/", "home", "u", "code"]);
  });

  test("the twisty expands a folder, and choosing it comes along with that", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    await page.locator(ROW).filter({ hasText: "code" }).locator("[data-tree-toggle]").click();

    await expect(page.locator(LABEL).filter({ hasText: "cadre" })).toHaveCount(1);
    await expect(page.locator(LABEL).filter({ hasText: "demo" })).toHaveCount(1);
    /*
      The twisty focuses its row as well as expanding it, so the folder being opened also becomes the
      candidate. Asserted rather than designed around: the footer follows focus, and a rule of "the
      row you touch is the row `Select` acts on" is easier to hold than one with an exception for the
      chevron. It is also recoverable in one click, which clearing the choice would not be.
    */
    await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u/code");
  });

  test("names the folder that would not list, and keeps the rest of the tree", async ({ page }) => {
    await gotoScenario(page, "path-picker-failed");

    // The scenario opens on a path the fake filesystem refuses, so the failure is the opening state.
    const alert = page.getByRole("alert");
    /*
      The scenario opens on `/home/u/forbidden`, which the fake filesystem does not have. The tree
      walks down as far as `/home/u` and finds no such child -- so unlike the flat picker, no daemon
      error is produced at all, and saying so is the picker's own job.
    */
    await expect(alert).toContainText("forbidden", { timeout: 20_000 });
    await expect(alert).toContainText("no such folder on this machine");
    // The tree survived it: the ancestors it did resolve are still there to browse from.
    await expect(page.locator(LABEL).filter({ hasText: "home" }).first()).toBeVisible();
  });

  test("Select is inert until something selectable is chosen", async ({ page }) => {
    await gotoScenario(page, "path-picker-failed");
    // Nothing was revealed, so nothing is selected and the button must not offer to act.
    await expect(page.getByRole("button", { name: "Select" })).toBeDisabled({ timeout: 20_000 });
    await expect(page.getByTestId("path-selection")).toHaveText("Pick a folder to continue.");
  });

  /*
    File mode, against the real widget. The jsdom stub cannot answer this: it is the widget that
    decides a folder is inert, and a stub that reported one anyway made `PreviewEmpty`'s tests pass
    with `Select` live for something the product refuses. Raised by an independent review.
  */
  test("in file mode a folder remains navigable and a file is what Select takes", async ({ page }) => {
    await gotoScenario(page, "path-picker-file");

    // Nothing is chosen on open: the picker reveals a *directory*, which this mode cannot take.
    await expect(page.getByTestId("path-selection")).toHaveText("Pick a file to continue.", { timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Select" })).toBeDisabled();

    await page.locator(ROW).filter({ hasText: "code" }).click();
    await expect(page.getByTestId("path-selection")).toHaveText("Pick a file to continue.");

    await page.locator(ROW).filter({ hasText: "notes.txt" }).click();
    await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u/notes.txt");
    await expect(page.getByRole("button", { name: "Select" })).toBeEnabled();
  });

  test("revealing a hidden folder keeps the branches already open", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    await page.locator(ROW).filter({ hasText: "code" }).locator("[data-tree-toggle]").click();
    await expect(page.locator(LABEL).filter({ hasText: "cadre" })).toHaveCount(1);

    await page.getByTestId("path-input").fill("/home/u/.dotdir");
    await page.keyboard.press("Enter");

    // The re-read the walk does on a miss is one level's children, not a rebuild: `.dotdir` appears
    // and `code` is still expanded beside it. The old dotfile toggle refreshed the whole tree for
    // this, and an earlier cut of that toggle disposed the widget and collapsed everything.
    await expect(page.locator(LABEL).filter({ hasText: ".dotdir" })).toHaveCount(1);
    await expect(page.locator(LABEL).filter({ hasText: "cadre" })).toHaveCount(1);
  });

  test("arrow keys move the selection without a click first", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    // The picker focuses its tree on open precisely so this works. Arrow keys move *focus* in a VS
    // Code list and leave selection alone, which is why the footer follows focus rather than
    // selection -- reading selection made the keyboard silently dead.
    await expect(page.getByRole("treeitem", { name: "u", exact: true })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u/code");
  });
});

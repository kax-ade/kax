/**
 * `PathPicker`, in a real browser, because its tree cannot render anywhere else.
 *
 * These cases were `src/components/PathPicker.test.tsx` until the picker moved onto VS Code's
 * `AsyncDataTree`. That widget is virtualized: it asks layout for a viewport height, and jsdom
 * answers 0, so every row assertion became vacuous -- measured, including with `clientHeight`,
 * `clientWidth` and `getBoundingClientRect` stubbed on the host, because the widget measures children
 * it generates itself. So the picker's *chrome* stays in jsdom (through the stub in
 * `test-support/path-tree-stub.ts`, exercised by `MachineSettingsModal` and `AddProjectDialog`) and
 * everything that needs real rows lives here.
 *
 * The fixture is the `path-picker` scenario: a fake filesystem answering `fs.roots`/`fs.listDir` over
 * the protocol, opened on `/home/u`.
 */
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

const ROW = ".monaco-list-row";
const LABEL = ".cadre-path-label";

/** The tree loads two VS Code modules dynamically, so "opened" is a state to wait for. */
async function openedOnHome(page: import("@playwright/test").Page) {
  await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u", { timeout: 20_000 });
}

test.describe("path picker", () => {
  test("opens on the initial path, revealed through its ancestors and expanded", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    // The chain down from the root, then `/home/u`'s own entries: a tree reveals a path by expanding
    // every ancestor, which is what makes those intermediate directories real traffic.
    await expect(page.locator(LABEL)).toHaveText(["/", "home", "u", "code", "notes.txt", "empty", "hidden"]);
  });

  test("hides dotfiles until asked, and lists them on request", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    // `.dotcfg` is in `/home/u` and absent from the rows above.
    await expect(page.locator(LABEL).filter({ hasText: ".dotcfg" })).toHaveCount(0);

    await page.getByLabel("show dotfiles").check();
    await expect(page.locator(LABEL).filter({ hasText: ".dotcfg" })).toHaveCount(1);
  });

  test("a file is shown but not selectable while choosing a directory", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    const file = page.locator(ROW).filter({ hasText: "notes.txt" });
    await expect(file).toHaveCount(1);
    await expect(file.locator(".cadre-path-row--inert")).toHaveCount(1);

    await file.click();
    // Still the folder the picker opened on. A click on a row that cannot be chosen leaves the choice
    // alone rather than clearing it: throwing away the folder the user had picked, because of a click
    // that could not mean anything, is a worse answer than ignoring the click.
    await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u");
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

    await page.locator(ROW).filter({ hasText: "code" }).locator(".monaco-tl-twistie").click();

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
  test("in file mode a folder is inert and a file is what Select takes", async ({ page }) => {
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

  test("the dotfile toggle keeps the branches already open", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    await page.locator(ROW).filter({ hasText: "code" }).locator(".monaco-tl-twistie").click();
    await expect(page.locator(LABEL).filter({ hasText: "cadre" })).toHaveCount(1);

    await page.getByLabel("show dotfiles").check();

    // A refresh of what is open, not a rebuild: `code` is still expanded, and `.dotcfg` has appeared
    // beside it. Toggling used to dispose the whole widget and collapse everything.
    await expect(page.locator(LABEL).filter({ hasText: ".dotcfg" })).toHaveCount(1);
    await expect(page.locator(LABEL).filter({ hasText: "cadre" })).toHaveCount(1);
  });

  test("arrow keys move the selection without a click first", async ({ page }) => {
    await gotoScenario(page, "path-picker");
    await openedOnHome(page);

    // The picker focuses its tree on open precisely so this works. Arrow keys move *focus* in a VS
    // Code list and leave selection alone, which is why the footer follows focus rather than
    // selection -- reading selection made the keyboard silently dead.
    await page.keyboard.press("ArrowDown");
    await expect(page.getByTestId("path-selection")).toHaveText("Selecting /home/u/code");
  });
});

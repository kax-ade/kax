import { expect } from "@playwright/test";
import { test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **What `Default` means, in a real browser** — the half the component suite cannot answer.
 *
 * jsdom renders the model menu into a portal with no layout, so a `toBeVisible()` there passes for a
 * description painted behind the card, clipped to zero height, or drawn under the composer. This
 * file opens the menu in an engine that does layout and **hit-tests** the sentence: the second line
 * of the `default` row is the only place a reader is told what that row resolves to, so "it is in
 * the DOM" is not the property worth pinning.
 *
 * Two scenarios, one case each, and neither writes a setting the other reads — no `describe.serial`.
 */

/** Open the composer's model menu and return the `default` row. */
async function openModelMenu(page: import("@playwright/test").Page) {
  await page.getByRole("combobox", { name: "model" }).click();
  const row = page.getByRole("option", { name: /^Default/ });
  await expect(row).toBeVisible();
  return row;
}

/**
 * Is `text` the topmost thing at its own centre?
 *
 * `toBeVisible()` answers "laid out and not `display:none`", which is true of an element painted
 * *behind* the card as well. This asks the browser the same question it will ask when a pointer
 * lands there — see `e2e/no-blank-file.spec.ts`, and the z-index defect that made it necessary.
 */
async function isOnTop(page: import("@playwright/test").Page, text: string): Promise<boolean> {
  const target = page.getByText(text, { exact: true });
  await expect(target).toBeVisible();
  const box = await target.boundingBox();
  expect(box, `"${text}" has no box`).not.toBeNull();
  return page.evaluate(
    ({ x, y, expected }) => {
      const hit = document.elementFromPoint(x, y);
      // The node the text is in, or any ancestor of it: the sentence may be wrapped in a clamp span
      // inside the option, and the hit lands on whichever of those is painted.
      return hit !== null && (hit.textContent ?? "").includes(expected);
    },
    { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2, expected: text },
  );
}

test("the model menu says what Default resolves to, in the vendor's own words", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-model-unpicked");

  // The reported defect: nobody has touched the model control, and it reads `Default` rather than a
  // placeholder — with Send live behind it rather than a "Choose a model." line.
  await expect(page.getByRole("combobox", { name: "model" })).toContainText("Default");
  await expect(page.getByText("Choose a model.")).toHaveCount(0);

  await openModelMenu(page);
  const sentence = "Whatever the CLI is configured for";
  expect(await isOnTop(page, sentence), "the resolution line is painted behind something").toBe(true);
  await page.screenshot({ path: "screenshots/default-model-menu.png" });
});

/**
 * The settings control, in a browser — and scrolled to, which is why it is here and not a scenario.
 *
 * The models half sits under an auth card, a mode list and a profile group, so it is below the fold
 * of every framed capture; a static scenario cannot scroll. This is also the only place the control's
 * *layering* is checked: it is a native `select` inside a scrolling panel, so "in the DOM" and "the
 * thing a pointer would hit" are two different claims.
 */
test("machine settings offers the default model, hit-testable and set to what the machine stored", async ({ page }) => {
  await gotoScenario(page, "machine-settings-providers-models");

  const picker = page.getByLabel("the model Claude starts with on this machine");
  await picker.scrollIntoViewIfNeeded();
  await expect(picker).toBeEnabled();
  // The stored value, as an *advertised* id rather than the complete id the row above is called by.
  await expect(picker).toHaveValue("claude-sonnet-5");

  const box = await picker.boundingBox();
  expect(box, "the default-model control has no box").not.toBeNull();
  const onTop = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.tagName ?? null,
    { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 },
  );
  expect(onTop, "something is painted over the default-model control").toBe("SELECT");

  await page.screenshot({ path: "screenshots/default-model-setting.png" });
});

test("a machine that has chosen a default says so on that row instead", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-machine-default");

  await openModelMenu(page);
  // The daemon's sentence, not the vendor's: with a machine default configured the vendor's
  // "currently Opus 4.8" would be false, so it is replaced rather than shown beside it.
  const sentence = "This machine is set to start claude-sonnet-5.";
  expect(await isOnTop(page, sentence), "the machine's own resolution is painted behind something").toBe(true);
  await expect(page.getByText("Whatever the CLI is configured for")).toHaveCount(0);
  // And the row is still the sentinel, so the spawn still drops the key and never suffixes it.
  await expect(page.getByRole("option", { name: /^Default/ })).toHaveAttribute("data-state", "checked");
  await page.screenshot({ path: "screenshots/default-model-menu-machine.png" });
});

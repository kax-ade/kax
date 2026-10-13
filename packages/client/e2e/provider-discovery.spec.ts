import { expect } from "@playwright/test";
import { test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **"Ask the endpoint", in an engine that does layout** (#450).
 *
 * The component suite pins the behaviour — that nothing is requested on a render, that a failure
 * writes nothing, that the write carries #419's token. What it cannot answer is whether any of it
 * is *readable*: jsdom has no layout, so `toBeVisible()` there is true of a control clipped to zero
 * width, painted under the profile row, or pushed off the bottom of a 560px modal. This page is a
 * dense settings form inside a scrolling dialog and the button sits on a row with three other
 * controls, so those are live risks rather than theoretical ones.
 *
 * Two cases, one scenario, no shared state — so no `describe.serial`. Both leave a screenshot
 * behind, because "see a change render before claiming it works" needs an artefact.
 */

/**
 * Is `text` the topmost thing at its own centre?
 *
 * The hit-test `e2e/no-blank-file.spec.ts` established, applied here for the reason that file gives:
 * `toBeVisible()` answers "laid out and not `display:none`", which is also true of an element
 * painted *behind* something. This asks the browser the question a pointer would.
 */
async function isOnTop(page: import("@playwright/test").Page, locator: import("@playwright/test").Locator) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, "the element has no box").not.toBeNull();
  return page.evaluate(
    ({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      return hit !== null && hit.closest("button") !== null;
    },
    { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 },
  );
}

test("the ask button and its disclaimer are on screen and clickable", async ({ page }) => {
  await gotoScenario(page, "machine-settings-providers-discover");

  const ask = page.getByRole("button", { name: "ask the Alaya proxy endpoint which models it serves" });
  await ask.scrollIntoViewIfNeeded();
  // Not merely in the DOM: the topmost thing at its own centre. The profile row is a flex line with
  // a radio, a name, a URL and two buttons on it, so "it is laid out" is not the property that
  // matters — a button under the row's own background is unclickable and looks fine in jsdom.
  expect(await isOnTop(page, ask), "the ask button is painted behind something").toBe(true);

  // The sentence that keeps the feature honest has to be readable *before* the button is pressed,
  // not only in the answer afterwards.
  const lead = page.getByText(/Ask the endpoint. makes Studio Workstation request/);
  await expect(lead).toBeVisible();
  await expect(lead).toContainText("using the token stored with it");
  await expect(lead).toContainText("it is not a promise that an id works");

  await page.screenshot({ path: "screenshots/machine-settings-providers-discover-before.png" });
});

test("the endpoint's answer lands on the profile and says where it came from", async ({ page }) => {
  await gotoScenario(page, "machine-settings-providers-discover");

  // Before: the profile lists nothing, which is the state a person reaches for this from.
  await expect(page.getByText("no models listed")).toBeVisible();

  await page.getByRole("button", { name: "ask the Alaya proxy endpoint which models it serves" }).click();

  // The report names the endpoint and the count. The count is the point of saying anything: 22 ids,
  // of which two are claude's, against a five-entry floor — which is the finding this feature is
  // a reaction to, made visible on the page.
  const report = page.getByRole("status").filter({ hasText: "reports 22 model ids." });
  await expect(report).toBeVisible();
  await expect(report).toContainText("http://192.0.2.20:18789/v1/models");

  // And the list on the row is now the endpoint's, not a hand-typed one.
  await expect(page.getByText(/^models: claude-fable-5, claude-opus-5,/)).toBeVisible();
  // No credential anywhere on the page, which is the property the whole wire shape exists for.
  await expect(page.locator("body")).not.toContainText("sk-");

  await page.screenshot({ path: "screenshots/machine-settings-providers-discover-after.png" });
});

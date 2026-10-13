import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * Portable history, in a real browser: an archive's own sealed CADRE transcript is what renders, and
 * an archive nothing here can read says so instead of being guessed at.
 *
 * Small on purpose - CI shards by file.
 */
test("an archive renders its portable CADRE transcript, not its raw vendor bytes", async ({ page }) => {
  await gotoScenario(page, "archived-session-portable");

  await expect(page.getByText("Rendered from the portable CADRE transcript.", { exact: true })).toBeVisible();
  await expect(page.getByText("Ship the portable archive.", { exact: true })).toBeVisible();
  // The raw chunk says something else, and is not what was rendered.
  await expect(page.getByText("Raw transcript, not rendered.")).toHaveCount(0);
  // A namespaced event from a provider this build has never heard of is a row, not a hole. It sits in
  // the turn's folded work, like every other machinery row.
  await page.getByRole("button", { name: /Show the work/ }).click();
  await expect(page.getByText("An event this version of CADRE cannot display").first()).toBeVisible();
});

test("an archive with no reader and no portable transcript is unavailable, not guessed", async ({ page }) => {
  await gotoScenario(page, "archived-session-unreadable");

  const alert = page.getByRole("alert");
  await expect(alert).toContainText("Cannot open this archive");
  await expect(alert).toContainText("no reader for gemini transcripts");
  await expect(page.getByText("Guessed through the Claude parser.")).toHaveCount(0);
});

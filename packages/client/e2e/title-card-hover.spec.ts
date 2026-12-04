import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * The sidebar's title cards (`hoverCard.ts`): they open the moment the pointer arrives, only one is
 * ever up, and a click puts the clicked title's card aside for a second.
 *
 * In a real browser because the click half is about event order jsdom does not have: a real press
 * focuses the title before its click, and focus arriving is itself a reason to open the card.
 *
 * Its own small file because CI shards `e2e/` by file. Nothing is stored, so it stays parallel.
 */

const cards = "[role='dialog'][aria-label^='details for'], [role='dialog'][aria-label$='project details']";

test("only one title card is up while the pointer runs across sessions and projects", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const row = (title: string) => page.getByRole("button", { name: new RegExp(`^open session ${title}`) });
  const project = page.locator("div[role='group'][aria-label='cadre'] [data-project-fold]");
  const steps = [
    [row("Fix the transport race"), "details for Fix the transport race"],
    [row("Rerun the codex smoke test"), "details for Rerun the codex smoke test"],
    [project, "cadre project details"],
    [row("Fix the transport race"), "details for Fix the transport race"],
  ] as const;

  await expect(project).toBeInViewport();
  const heading = (await project.boundingBox())!;
  const x = Math.round(heading.x + heading.width / 2);
  for (const [target, card] of steps) {
    await expect(target).toBeInViewport();
    const box = (await target.boundingBox())!;
    expect(x).toBeGreaterThan(box.x);
    expect(x).toBeLessThan(box.x + box.width);
    // Keep the same x across titles so the pointer travels vertically along the sidebar.
    await page.mouse.move(x, box.y + box.height / 2);
    // Opens with no resting delay, and it is the only card: the one before it has gone.
    await expect(page.getByRole("dialog", { name: card, exact: true })).toBeVisible({ timeout: 300 });
    await expect(page.locator(cards)).toHaveCount(1);
  }
});

test("a click on a session title closes its card for a second, then brings it back", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const row = page.getByRole("button", { name: /^open session Fix the transport race/ });
  const card = page.getByRole("dialog", { name: "details for Fix the transport race", exact: true });

  await row.hover();
  await expect(card).toBeVisible();
  await row.click();
  await expect(card).toHaveCount(0);
  await page.waitForTimeout(600);
  await expect(card).toHaveCount(0);
  await expect(card).toBeVisible({ timeout: 1500 });
});

test("leaving and coming back during the pause opens the card at once", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const project = page.locator("div[role='group'][aria-label='cadre'] [data-project-fold]");
  const card = page.getByRole("dialog", { name: "cadre project details" });

  await project.hover();
  await expect(card).toBeVisible();
  await project.click();
  await expect(card).toHaveCount(0);
  await page.mouse.move(5, 700);
  await project.hover();
  await expect(card).toBeVisible({ timeout: 300 });
});

/**
 * The Summary card's git sections in their four states (#1134), asserted and captured.
 *
 * Every state in both themes and both languages, because each sentence here is one the owner
 * asked to be honest about: "Commits by this chat" must list only that chat's, a chat that made
 * none must say so rather than show the branch, and without `gh` the commits' `#N` must read as
 * unchecked references. The captures go to `screenshots/` (gitignored) for a person to look at; the
 * assertions are what makes this a test.
 *
 * Small and on its own, so CI's per-file sharding gives it its own worker.
 */
import { mkdirSync } from "node:fs";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test.beforeAll(() => {
  mkdirSync("screenshots", { recursive: true });
});

const CARD = "[data-testid='summary-card']";

/**
 * The card's git sections, photographed on their own.
 *
 * The card scrolls, and in a 1000px window the Issues section is below its fold - a full-page shot
 * would photograph the goals and miss the thing under review. So the last git section is scrolled
 * into view and the *card* is the shot.
 */
async function shootGit(page: import("@playwright/test").Page, path: string): Promise<void> {
  const sections = page.locator(`${CARD} [data-summary-section^='git']`);
  if ((await sections.count()) > 0) await sections.last().scrollIntoViewIfNeeded();
  await page.locator(CARD).screenshot({ path });
}

for (const locale of ["en", "zh-CN"] as const) {
  test.describe(`the git sections, ${locale}`, () => {
    test.use({ locale });
    test.beforeEach(async ({ page }) => {
      if (locale !== "zh-CN") return;
      await page.addInitScript(() => {
        localStorage.setItem("cadre.settings", JSON.stringify({ locale: "zh-CN" }));
      });
    });

    /** A word that only appears once the catalog for this locale has landed. */
    const commitsTitle = locale === "en" ? "Commits by this chat" : "本对话的提交";

    for (const mode of ["light", "dark"] as const) {
      const shot = (id: string) => `screenshots/${id}-${mode}-${locale}.png`;

      test(`this chat's two commits, then the issues they reference (${mode})`, async ({ page }) => {
        await page.setViewportSize({ width: 1400, height: 1000 });
        await gotoScenario(page, "session-git-own-commits", { query: { mode } });
        const card = page.locator(CARD);
        await expect(card.getByText(commitsTitle)).toBeVisible();
        // Two of the branch's six, and not the first two of it: a colleague's commit is between them.
        await expect(card.getByTestId("summary-git-session-commit")).toHaveCount(2);
        await expect(card.getByTestId("summary-git-commit")).toHaveCount(0);
        // #1063 is an issue; #1059 was referenced too but is a pull request, so it is not a row.
        await expect(card.getByTestId("summary-git-issue")).toHaveCount(1);
        await expect(card.getByTestId("summary-git-issue")).toHaveAttribute("data-number", "1063");
        await expect(card.getByTestId("summary-git-reference")).toHaveCount(0);
        await shootGit(page, shot("session-git-own-commits"));

        // The branch's history is one click away, and is all of it.
        await card.getByTestId("summary-git-branch-history").click();
        await expect(card.getByTestId("summary-git-commit").first()).toBeVisible();
        await shootGit(page, shot("session-git-branch-history"));
      });

      test(`a chat that made no commits says so (${mode})`, async ({ page }) => {
        await page.setViewportSize({ width: 1400, height: 1000 });
        await gotoScenario(page, "session-git-no-commits", { query: { mode } });
        const card = page.locator(CARD);
        await expect(card.getByTestId("summary-git-no-session-commits")).toBeVisible();
        await expect(card.getByTestId("summary-git-commit")).toHaveCount(0);
        await shootGit(page, shot("session-git-no-commits"));
      });

      test(`without gh, the commits' numbers are unchecked references (${mode})`, async ({ page }) => {
        await page.setViewportSize({ width: 1400, height: 1000 });
        await gotoScenario(page, "session-git-no-gh", { query: { mode } });
        const card = page.locator(CARD);
        await expect(card.getByText(commitsTitle)).toBeVisible();
        await expect(card.getByTestId("summary-git-reference")).toHaveCount(2);
        await expect(card.getByTestId("summary-git-issue")).toHaveCount(0);
        await expect(card.getByTestId("summary-git-references-unchecked")).toBeVisible();
        await expect(card.getByTestId("summary-git-pr")).toHaveCount(0);
        await shootGit(page, shot("session-git-no-gh"));
      });

      test(`a chat outside a repository draws no git at all (${mode})`, async ({ page }) => {
        await page.setViewportSize({ width: 1400, height: 1000 });
        await gotoScenario(page, "session-git-not-repo", { query: { mode } });
        const card = page.locator(CARD);
        await expect(card).toBeVisible();
        await expect(card.locator("[data-summary-section^='git']")).toHaveCount(0);
        await shootGit(page, shot("session-git-not-repo"));
      });
    }
  });
}

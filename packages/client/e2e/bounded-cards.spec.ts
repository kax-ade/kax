import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/*
  The agent question card sits outside the transcript's own scroll area, above the composer. It had
  no height limit, so in a short window a request with a couple of questions and a notes field
  pushed its own Send and Skip below the bottom edge, where nothing could scroll to them. It is
  bounded now, and its questions scroll inside it.
*/
test("a question card keeps Send on screen in a short window, and scrolls its questions", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 520 });
  await gotoScenario(page, "agent-question");

  const send = page.getByRole("button", { name: /send answer/i });
  await expect(send).toBeVisible();
  const box = await send.boundingBox();
  expect(box, "Send has a layout box").not.toBeNull();
  expect(box!.y + box!.height, "Send ends inside the window").toBeLessThanOrEqual(520);

  const scrolls = await page.getByRole("group").first().evaluate((group) => {
    const scroller = group.parentElement!;
    return scroller.scrollHeight > scroller.clientHeight && getComputedStyle(scroller).overflowY === "auto";
  });
  expect(scrolls, "the questions scroll inside the card").toBe(true);
});

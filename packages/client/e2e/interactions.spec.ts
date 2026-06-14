import { expect, test } from "@playwright/test";
import { gotoScenario } from "./_ready";

test("allowing a permission request records a permission decision", async ({ page }) => {
  await gotoScenario(page, "permission-prompt");
  await page.getByRole("button", { name: "Allow" }).click();

  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "permission.decision",
        sessionId: "session-permission",
        requestId: "request-1",
        decision: "allow",
      }),
    ]),
  );
});

test("submitting composer text records session input", async ({ page }) => {
  const text = "Run the browser scenario gate";
  await gotoScenario(page, "session-transcript");
  await page.getByRole("textbox").fill(text);
  await page.keyboard.press("Enter");

  const sent = await page.evaluate(() => window.__cadreScenario?.sent ?? []);
  expect(sent).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "session.input",
        sessionId: "session-claude",
        text,
      }),
    ]),
  );
});


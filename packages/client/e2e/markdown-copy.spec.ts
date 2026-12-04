import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { MARKDOWN_DOCUMENT_SOURCE, markdownTranscriptSample } from "../src/scenarios/seed.js";

for (const scenario of ["markdown-transcript", "markdown-document", "markdown-document-dark"]) {
  test(`copies plain code with the keyboard in ${scenario}`, async ({ page }) => {
    const writes: string[] = [];
    await page.exposeFunction("recordCopiedCode", (text: string) => { writes.push(text); });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: (text: string) => (window as unknown as { recordCopiedCode(text: string): Promise<void> }).recordCopiedCode(text) },
      });
    });
    await gotoScenario(page, scenario);
    const button = page.getByRole("button", { name: "Copy code", exact: true }).first();
    const block = button.locator("xpath=ancestor::div[pre][1]");
    // Tokenization uses <br>, so DOM textContent would lose the source's newlines.
    const source = scenario === "markdown-transcript"
      ? markdownTranscriptSample().find((event) => event.kind === "assistant_text")!.data as { text: string }
      : { text: MARKDOWN_DOCUMENT_SOURCE };
    const expected = /```[^\n]*\n([\s\S]*?)\n```/.exec(source.text)![1];
    await expect(button).toBeVisible();
    expect(await block.locator("pre").evaluate((node) => getComputedStyle(node).marginTop)).toBe("0px");
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(block.getByRole("status")).toHaveText("Copied");
    expect(writes).toEqual([expected]);
    expect(await block.locator("pre button").count()).toBe(0);
  });
}

test("a refused clipboard reports failure without altering the code", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => { throw new Error("denied"); } },
    });
  });
  await gotoScenario(page, "markdown-transcript");
  const button = page.getByRole("button", { name: "Copy code", exact: true }).first();
  const block = button.locator("xpath=ancestor::div[pre][1]");
  // Tokenization replaces source newlines with <br>; compare one stable rendering.
  await expect(block.locator("pre")).toHaveAttribute("data-markdown-fence", "tokenized");
  const before = await block.locator("pre code").textContent();
  await button.click();
  await expect(block.getByRole("status")).toHaveText("Could not copy. Select the code and copy it yourself.");
  expect(await block.locator("pre code").textContent()).toBe(before);
});

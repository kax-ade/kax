import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * Media in an archive, in a real browser: the images a portable transcript's bundle carries are
 * drawn with no daemon to read them from, a file is offered to save, and what the archive did not
 * keep is marked where it was and counted.
 *
 * Small on purpose - CI shards by file.
 */
test("an archive draws its pasted image and a tool's screenshot from the bundle", async ({ page }) => {
  await gotoScenario(page, "archived-session-media");

  await expect(page.getByText("Here is the mockup and the spec.", { exact: true })).toBeVisible();
  // The pasted image: an inline tile under the prompt, its bytes from the bundle.
  const attached = page.getByRole("group", { name: "Attached images" }).or(page.getByLabel("Attached images"));
  await expect(attached.locator("img").first()).toBeVisible();
  await expect
    .poll(() => attached.locator("img").first().evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(96);

  // The attached PDF is a file to save, and the image the archive did not keep says so.
  const files = page.locator("[data-attached-files]");
  await expect(files.getByRole("button", { name: "Save spec.pdf" })).toBeVisible();
  await expect(files).toContainText("image.png — not kept: the archive's space for images was full");

  // Counted once, above the transcript.
  await expect(page.locator("[data-archive-media-missing]")).toContainText(
    "1 image or file from this session is not in the archive",
  );

  // A version-2 archive offers its ATIF bundle, saying that the copy is decrypted.
  const exportBar = page.locator("[data-archive-export]");
  await expect(exportBar.getByRole("button", { name: "Export as ATIF" })).toBeEnabled();
  await expect(exportBar).toContainText("decrypted copy");

  // The screenshot whose output said only `[input_image]` is drawn from the bundle too.
  await page.getByRole("button", { name: /Show the work/ }).click();
  await expect(page.getByLabel("Images from this turn").or(page.getByLabel("Images from this tool call")).locator("img").first())
    .toBeVisible();
});

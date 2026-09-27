import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * The About box's legal content in a real browser (#753, #740).
 *
 * `AboutSettings.test.tsx` loads THIRD_PARTY_NOTICES through vitest's transform. What only a real
 * bundle can answer is whether the page can fetch it at all: the file sits at the repository root,
 * outside this package, and the dynamic `?raw` import is a separate chunk the browser requests on
 * the click. A dev server refusing the path, or a build dropping the chunk, would show "Loading..."
 * forever or the failure line -- both of which fail here.
 *
 * Small and stateless on purpose: CI shards `e2e/` by file, and nothing here is stored.
 */

test("the About box shows the disclaimer, and the bundled third-party notices on request", async ({ page }) => {
  await gotoScenario(page, "settings-about");
  await expect(page.getByText("CADRE is an independent project and is not affiliated with", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Show third-party notices" }).click();
  const notices = page.getByLabel("third-party notices");
  await expect(notices).toBeVisible();
  await expect(notices).toContainText("# Third-party notices");
  await expect(notices).toContainText("MPL-2.0");
  await expect(page.getByText("The third-party notices could not be loaded.")).toHaveCount(0);
});

test("the create-account form on the official relay states what the click agrees to", async ({ page }) => {
  await gotoScenario(page, "signin-register-official");
  const consent = page.getByTestId("legal-consent");
  await expect(consent).toContainText("By creating an account you agree to the beta terms");
  await expect(consent.getByRole("link", { name: "beta terms" })).toHaveAttribute("href", "https://relay.test/terms");
  await expect(consent.getByRole("link", { name: "privacy notice" })).toHaveAttribute("href", "https://relay.test/privacy");
});

test("a relay that is not the official one gets no links", async ({ page }) => {
  await gotoScenario(page, "signin-register-verified");
  await expect(page.getByRole("button", { name: "Create account" }).last()).toBeVisible();
  await expect(page.getByTestId("legal-consent")).toHaveCount(0);
});

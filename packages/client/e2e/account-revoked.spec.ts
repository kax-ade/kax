import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **A revoked device is told so, once, and is not shown an outage** (#203 §F).
 *
 * The scenarios run the real app against the virtual relay, whose `/auth/verify` answers the
 * relay's 403 `device revoked` / `account suspended`. The unit tests hold the mapping and the copy.
 * What only a browser can show is the whole path: `AppShell` starts the real machine-list registry,
 * its handshake is refused, and what lands on screen is one notice naming the account instead of
 * the "Relay network disconnected" bar and the "could not be loaded" card, with no retry behind it.
 *
 * Its own small file: CI shards by file, and nothing here shares stored state.
 */
test.describe("refused account", () => {
  test("a revoked device says which account to sign back in to, and stops asking", async ({ page }) => {
    await gotoScenario(page, "account-revoked");

    await expect(page.getByText("This account was revoked on this device")).toBeVisible();
    await expect(page.getByText(/Scenario User on relay\.test was signed out of this device/)).toBeVisible();
    await expect(page.getByText(/Sign in again/)).toBeVisible();
    await expect(page.getByText("The machine list could not be loaded")).toHaveCount(0);
    await expect(page.getByText(/Relay network disconnected/i)).toHaveCount(0);

    // Final, not retried: the app's backoff starts at 4 s, so a count that holds past it means no
    // retry was armed. Compared with itself rather than with 1, because a dev build's strict mode
    // may legitimately start the effect twice.
    const asked = await page.evaluate(() => window.__virtualRelayVerifyCalls ?? 0);
    expect(asked).toBeGreaterThan(0);
    await page.waitForTimeout(5_000);
    expect(await page.evaluate(() => window.__virtualRelayVerifyCalls ?? 0)).toBe(asked);
    await expect(page.getByText("The machine list could not be loaded")).toHaveCount(0);
  });

  test("a suspended account names the operator's remedy instead", async ({ page }) => {
    await gotoScenario(page, "account-suspended");
    await expect(page.getByText("This account is suspended")).toBeVisible();
    await expect(page.getByText(/Scenario User on relay\.test has been suspended by the relay's operator/)).toBeVisible();
    await expect(page.getByText("This account was revoked on this device")).toHaveCount(0);
  });
});

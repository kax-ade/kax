import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **A stale engine is said out loud, in a real browser, with a button the reader can actually hit.**
 *
 * #451: an engine built before a feature merged presents as a feature that does not exist. The unit
 * tests already hold the comparison and the copy. What only a browser can answer is the two things
 * that made the previous version of this problem invisible:
 *
 * - **The whole mechanism is a build-time `define`.** `APP_BUILD` comes from `vite.config.ts`, so
 *   the comparison exists only if the define survived into the served bundle. A jsdom test with a
 *   hand-passed `appBuild` prop passes whether or not it did; this scenario passes no prop, so the
 *   app's *real* stamp is what the fixture's 2026-01-14 engine is compared against.
 * - **Being on screen is not being reachable.** `toBeVisible()` reports size and computed
 *   visibility, which a button painted under something else still has. The notice lives in a
 *   sidebar column beside a workbench part, so the assertion is `elementFromPoint` at the button's
 *   own centre — the same question the browser asks when the reader clicks.
 *
 * Its own small file: CI shards by file, and nothing here shares stored state, so it stays
 * `fullyParallel`.
 */
test.describe("stale engine notice", () => {
  test("names both revisions and the remedy, from the app's own build stamp", async ({ page }) => {
    await gotoScenario(page, "stale-engine-notice");

    const notice = page.getByRole("alert", { name: "engine older than this app" });
    await expect(notice).toBeVisible();
    // The engine's revision and its date, both from the fixture.
    await expect(notice).toContainText("9c1e004");
    await expect(notice).toContainText("2026-01-14");
    // The remedy is a verb, not a diagnosis. "Version mismatch" is what the reader already had.
    await expect(notice).toContainText(/Restarting the engine/i);

    // The app's own commit, which nothing in the fixture supplies: it can only have come through
    // the define. Asserted as a shape rather than a literal, since it changes on every commit.
    const text = (await notice.textContent()) ?? "";
    const app = /this app was built from ([0-9a-f]{7,40})\./.exec(text);
    expect(app, `the app's build stamp never reached the bundle: ${text}`).not.toBeNull();
    expect(app![1]).not.toBe("9c1e004");
  });

  test("puts the Restart button under the cursor, not merely on the page", async ({ page }) => {
    await gotoScenario(page, "stale-engine-notice");

    const restart = page.getByRole("button", { name: "Restart engine" });
    await expect(restart).toBeVisible();
    const box = (await restart.boundingBox())!;
    const owned = await page.evaluate(
      ([x, y]) => {
        const hit = document.elementFromPoint(x as number, y as number);
        return hit === null ? null : (hit.closest("button")?.textContent ?? hit.tagName);
      },
      [box.x + box.width / 2, box.y + box.height / 2],
    );
    expect(owned).toBe("Restart engine");
  });

  test("goes away when dismissed and stays gone for that engine", async ({ page }) => {
    await gotoScenario(page, "stale-engine-notice");

    const notice = page.getByRole("alert", { name: "engine older than this app" });
    await expect(notice).toBeVisible();
    await page.getByRole("button", { name: "Dismiss" }).click();
    await expect(notice).toHaveCount(0);

    // The daemon poll keeps answering with the same stale engine. A notice that came back on the
    // next tick would be un-dismissible nagging rather than a dismissal.
    await page.waitForTimeout(1_000);
    await expect(notice).toHaveCount(0);
  });

  test("says the same thing in Connection settings, where the engine is managed", async ({ page }) => {
    await gotoScenario(page, "daemon-build-skew");

    // The versions line is the one a person reads to find out what they are running, and before
    // this it said `cadred 0.1.0 · protocol 0.1.0` for every build ever made.
    await expect(page.getByLabel("daemon versions")).toContainText("build 9c1e004");

    const note = page.getByLabel("engine build skew");
    await expect(note).toBeVisible();
    await expect(note).toContainText("9c1e004");
    await expect(note).toContainText(/Restart it/i);

    // Nothing is gated on it: the engine is still fully manageable from the same panel.
    await expect(page.getByLabel("stop daemon")).toBeVisible();
    await expect(page.getByLabel("restart daemon")).toBeVisible();
  });
});

/**
 * The composer's edge is its focus indicator, and this is the measurement that keeps it one.
 *
 * `COMPOSER_CARD` carries two border colours: `--border` faded towards `--card` at rest, and
 * `--border` carried towards `--foreground` while the field has focus. The focused half is a
 * `has-[textarea:focus]:border-[color-mix(...)]` utility, i.e. an arbitrary value inside an
 * arbitrary variant -- if Tailwind ever stops emitting it, the class string still *reads* correct
 * and focusing the field silently does nothing. That is exactly the failure this file exists to
 * catch, so it asserts on the colour the browser computes rather than on the attribute.
 *
 * Both composers are checked because they are one shape held in one constant: a change that reaches
 * only one of them is the drift `composer-chrome.ts` was written to prevent.
 */
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/** The card's own edge colour, as three 0-255 channels. */
async function edge(card: Locator): Promise<[number, number, number]> {
  const raw = await card.evaluate((el) => getComputedStyle(el).borderTopColor);
  const nums = raw.match(/[\d.]+/g)?.map(Number) ?? [];
  // `color-mix()` computes to `color(srgb r g b)` with 0-1 channels in Chromium, to `rgb()` elsewhere.
  return raw.startsWith("color(")
    ? [nums[0] * 255, nums[1] * 255, nums[2] * 255]
    : [nums[0], nums[1], nums[2]];
}

/** How far the edge stands off the card behind it - the thing "fainter" and "firmer" actually mean. */
async function standoff(card: Locator): Promise<number> {
  const [er, eg, eb] = await edge(card);
  const fill = await card.evaluate((el) => getComputedStyle(el).backgroundColor);
  const [fr, fg, fb] = fill.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0];
  return Math.abs(er - fr) + Math.abs(eg - fg) + Math.abs(eb - fb);
}

/** Measure the edge before and after the caret lands in the field, letting the transition settle. */
async function restThenFocused(page: Page, card: Locator, field: Locator) {
  const rest = await standoff(card);
  await field.click();
  await expect(field).toBeFocused();
  await page.waitForTimeout(400); // `transition-colors` is 150ms; this is slack, not a race.
  return { rest, focused: await standoff(card) };
}

test("the live composer's edge firms up while the field has focus", async ({ page }) => {
  await gotoScenario(page, "session-transcript");
  const card = page.locator(".cadre-composer-card").first();
  const field = page.getByPlaceholder(/Type a message/);
  await expect(field).toBeVisible();

  const { rest, focused } = await restThenFocused(page, card, field);
  // A floor, not the design value: measured margins are 2.8x (dark) and 2.6x (light), and the point
  // is that focus is *visibly* firmer, so a deliberate softening does not have to come here first.
  expect(focused).toBeGreaterThan(rest * 1.5);
});

test("the new-chat card's edge firms up too, from the same constant", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-empty");
  const card = page.locator(".cadre-composer-card").first();
  const field = card.locator("textarea");
  await expect(field).toBeVisible();
  await field.blur(); // the new-chat field autofocuses, and "at rest" has to mean unfocused.
  await page.waitForTimeout(400);

  const { rest, focused } = await restThenFocused(page, card, field);
  // A floor, not the design value: measured margins are 2.8x (dark) and 2.6x (light), and the point
  // is that focus is *visibly* firmer, so a deliberate softening does not have to come here first.
  expect(focused).toBeGreaterThan(rest * 1.5);
});

/*
 * And the edge is not the *only* thing indicating focus, which is the part the standoff above cannot
 * speak to.
 *
 * `standoff` is a channel-sum, not a contrast ratio, so it passes on a palette where the edge change
 * is invisible: on `styles.css`'s own first-paint default it reads 19 -> 137 while the real state
 * change is 1.47:1. The edge is the affordance; `--ring` is what carries WCAG 2.4.13's 3:1, because
 * it is the one token `theme/resolve.ts` will downgrade to the UA's two-tone ring when no palette
 * colour is provably visible.
 *
 * Worth knowing why this can be asserted here at all: the vendor rule that forced this whole
 * arrangement lives under `.monaco-workbench-part`, which a scenario has no ancestor of -- so the
 * *suppression* is unreachable from Playwright (`composer-focus.test.ts` pins it as text) while the
 * *ring* is plain CSS on the card and computes normally.
 */
test("the card draws the measured ring, so the edge is not the only indicator", async ({ page }) => {
  await gotoScenario(page, "session-transcript");
  const card = page.locator(".cadre-composer-card").first();
  const field = page.getByPlaceholder(/Type a message/);
  await expect(field).toBeVisible();

  const outlineOf = async (): Promise<{ style: string; width: string }> =>
    card.evaluate((el) => {
      const s = getComputedStyle(el);
      return { style: s.outlineStyle, width: s.outlineWidth };
    });

  // At rest the card has no ring of its own; the faint edge is doing the work.
  expect((await outlineOf()).style).toBe("none");

  await field.click();
  await expect(field).toBeFocused();
  await page.waitForTimeout(400);

  const { style, width } = await outlineOf();
  expect(style).not.toBe("none");
  expect(width).not.toBe("0px");
});

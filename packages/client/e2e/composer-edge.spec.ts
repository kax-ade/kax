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

/**
 * Any computed colour, as three 0-255 channels.
 *
 * `color-mix()` computes to `color(srgb r g b)` with **0-1** channels in Chromium and to `rgb()`
 * with 0-255 elsewhere, so the two need telling apart before they can be subtracted. This applies to
 * the fill as well as the edge: reading one normalised and the other not made every comparison below
 * meaningless the moment a palette token stopped being a plain hex, which `theme/schema.ts` permits
 * and `tailwind.config.js` was written for.
 */
function channels(raw: string): [number, number, number] {
  const n = raw.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0];
  const scale = raw.startsWith("color(") ? 255 : 1;
  return [(n[0] ?? 0) * scale, (n[1] ?? 0) * scale, (n[2] ?? 0) * scale];
}

/** The card's own edge colour, as three 0-255 channels. */
async function edge(card: Locator): Promise<[number, number, number]> {
  return channels(await card.evaluate((el) => getComputedStyle(el).borderTopColor));
}

/** How far the edge stands off the card behind it - the thing "fainter" and "firmer" actually mean. */
async function standoff(card: Locator): Promise<number> {
  const [er, eg, eb] = await edge(card);
  const [fr, fg, fb] = channels(
    await card.evaluate((el) => getComputedStyle(el).backgroundColor),
  );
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
 * And the edge is the *only* thing indicating focus, which is the part the standoff above cannot
 * speak to.
 *
 * A `--ring` outline sat on the card until 2026-09-02, and this case is the inverse of the one that
 * pinned it: the blue rectangle is what this card exists to replace, so drawing one the moment the
 * caret lands defeated the shape. It fails if an outline comes back, in either state.
 *
 * The trade is recorded rather than hidden. `standoff` is a channel-sum, not a contrast ratio, so it
 * passes on a palette where the edge change is invisible: on `styles.css`'s own first-paint default
 * it reads 19 -> 137 while the real state change is 1.47:1, under the 3:1 of WCAG 2.4.13. The edge
 * and the bevel below are the affordance *and* the indicator now, and the bevel is 8% of
 * `--foreground`, so it does not close that gap either; `composer-chrome.ts` carries the reasoning.
 *
 * Worth knowing why this can be asserted here at all: the vendor rule that forced the whole
 * arrangement lives under `.monaco-workbench-part`, which a scenario has no ancestor of -- so the
 * *suppression* is unreachable from Playwright (`composer-focus.test.ts` pins it as text) while what
 * the card draws itself is plain CSS and computes normally.
 */
test("the card draws no ring of its own, focused or not", async ({ page }) => {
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
  await page.waitForTimeout(400); // `transition-colors` is 150ms; this is slack, not a race.

  // And focus adds none: the edge firmed up and the bevel arrived, and that is the whole indicator.
  expect((await outlineOf()).style).toBe("none");
});

/*
 * The bevel, measured rather than read off the class string.
 *
 * `shadow-[...]` is an arbitrary value inside an arbitrary variant and Tailwind emits it through
 * the `--tw-shadow` indirection, so there are two places it can silently evaporate while
 * `COMPOSER_CARD` still reads exactly right. At rest the card must have no shadow at all -- the
 * whole point is that an untouched composer looks untouched -- and on focus it must gain both
 * layers, the inset lip and the drop.
 */
test("focus presses the card in with a bevel, and rest has none", async ({ page }) => {
  await gotoScenario(page, "session-transcript");
  const card = page.locator(".cadre-composer-card").first();
  const field = page.getByPlaceholder(/Type a message/);
  await expect(field).toBeVisible();

  const shadowOf = async (): Promise<string> =>
    card.evaluate((el) => getComputedStyle(el).boxShadow);

  expect(await shadowOf()).toBe("none");

  await field.click();
  await expect(field).toBeFocused();
  await page.waitForTimeout(400); // the transition is 150ms; this is slack, not a race.

  const focused = await shadowOf();
  expect(focused).not.toBe("none");
  /*
   * Two layers, matched on their offsets rather than on the separator between them: the drop's
   * colour serializes as `color(srgb 0 0 0 / 0.16)` here, with no comma in it, but a browser that
   * wrote `rgba(0, 0, 0, 0.16)` instead would put commas *inside* a layer and a comma test would
   * then pass on the inset alone. Either layer going missing is the regression.
   */
  expect(focused).toContain("inset");
  expect(focused.split("inset").length - 1).toBe(1);
  expect(focused, "the inset lip").toMatch(/0px 1px 2px/);
  expect(focused, "the drop beneath").toMatch(/0px 1px 3px/);
});

/*
 * Send is the last stop inside the card, and this is the only thing asserting it.
 *
 * #491 moved Send from second (field -> paperclip -> Send, with the model pill on a separate strip
 * outside the card) to last (field -> paperclip -> model -> Send). That is the right order for the
 * new shape -- the toolbar reads left-to-right as "what this message is", then "send it" -- but it
 * is a keyboard-order change on the most-used control in the app and nothing in the suite noticed.
 *
 * Asserted structurally rather than as a list of labels: the model footer's contents differ between
 * the two composers and across providers, so naming them would make this fail on unrelated changes.
 * What must hold is that Send is last and the paperclip is first.
 */
test("Send is the final stop in the card's tab order", async ({ page }) => {
  await gotoScenario(page, "session-transcript");
  const card = page.locator(".cadre-composer-card").first();
  await expect(card).toBeVisible();

  /*
   * With a message in the field, because Send is `disabled` while the composer is empty and a
   * disabled button is not a tab stop at all. Measuring the empty card would "pass" a state in
   * which Send is absent from the order entirely, which is the opposite of what this pins.
   */
  const field = page.getByPlaceholder(/Type a message/);
  await field.fill("a message, so Send is a stop");
  await expect(card.locator("button[aria-label='Send message']")).toBeEnabled();

  const order = await card.evaluate((el) =>
    [
      ...el.querySelectorAll<HTMLElement>(
        'textarea, button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ]
      // Radix renders offscreen helper nodes inside a trigger; only visible controls are stops.
      .filter((n) => n.offsetParent !== null || n.tagName === "TEXTAREA")
      .map((n) => n.getAttribute("aria-label") ?? n.tagName.toLowerCase()),
  );

  expect(order.length).toBeGreaterThanOrEqual(3);
  expect(order[0]).toBe("Message");
  expect(order[1]).toBe("Attach a file");
  expect(order.at(-1)).toBe("Send message");
});

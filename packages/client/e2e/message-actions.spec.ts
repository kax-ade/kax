import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/** Floating hover actions on prompts, always-visible response buttons, and accessible tooltips. */

/** The reader's own prompt's row. */
const USER_ROW = "[data-message-actions='user']";
/** The agent's answer's row. */
const ASSISTANT_ROW = "[data-message-actions='assistant']";

/**
 * How much of a control is on screen, from the browser's own hit-testing.
 *
 * `toBeVisible()` is not enough for "always shown": Playwright treats an element with zero opacity or
 * zero size as visible in some configurations, and it does not consult the element that is actually
 * under the pointer. `elementFromPoint` at the control's own centre is the browser answering "would
 * a click here land on this?", which is exactly the question "is it shown, before any hover"
 * reduces to. This is the assertion the whole change turns on.
 */
async function hittable(page: Page, selector: string): Promise<boolean> {
  return page.evaluate((sel) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) return false;
    const box = el.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return false;
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return hit !== null && (el === hit || el.contains(hit));
  }, selector);
}

test("user actions reveal over the message without reserving space or reflowing", async ({ page }) => {
  await gotoScenario(page, "message-actions-at-rest");
  const row = page.locator(USER_ROW).first();
  await expect(row).toBeVisible();
  // Measure after the font settles so a font swap is not mistaken for hover reflow.
  await page.evaluate(() => document.fonts.ready);

  expect(await hittable(page, `${USER_ROW} [data-testid='message-copy']`)).toBe(false);

  const opacity = await row.evaluate((el) => getComputedStyle(el).opacity);
  expect(opacity).toBe("0");
  const bounds = await row.boundingBox();
  await row.locator("xpath=..").locator('[data-turn="user"]').hover();
  await expect(row).toHaveCSS("opacity", "1");
  await page.mouse.move(0, 0);
  await expect(row).toHaveCSS("opacity", "0");
  await row.locator("xpath=..").locator('[data-turn="user"]').hover();
  await row.hover();
  await expect(row).toHaveCSS("opacity", "1");
  await expect(row).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(row).toHaveCSS("padding-top", "4px");
  expect(await row.boundingBox()).toEqual(bounds);
  const sent = row.locator("[data-message-sent]");
  await expect(sent).toHaveText(/\d+:\d+/);
  expect((await sent.boundingBox())!.x).toBeLessThan((await row.locator("[data-testid='message-copy']").boundingBox())!.x);
});

test("assistant actions stay visible while footer metadata reveals on hover", async ({ page }) => {
  await gotoScenario(page, "message-actions-at-rest");
  const row = page.locator(ASSISTANT_ROW).last();
  const details = row.locator("[data-response-details]");
  await expect(row).toHaveCSS("opacity", "1");
  await expect(details).toHaveCSS("display", "none");
  await expect(details).toContainText(/tool use/);
  await expect(details.locator(":scope > span").first()).toHaveText(/\d+ tool uses?/);
  await expect(details).not.toContainText(/\b\d+(?:ms|s|m|h)\b/);
  await expect(page.locator("[data-round-header]").last()).toContainText("cooked for");
  await expect(page.locator("[data-round-header]").last()).not.toContainText(/tool use|done \d/);
  await row.hover();
  await expect(details).toHaveCSS("opacity", "1");
  await page.mouse.move(0, 0);
  await row.locator("[data-testid='message-copy']").focus();
  await expect(details).toHaveCSS("opacity", "1");
  await page.screenshot({ path: "screenshots/response-footer-metadata.png" });
});

test("the hover row is outside the message layout", async ({ page }) => {
  await gotoScenario(page, "message-actions-at-rest");
  const message = page.locator(USER_ROW).first().locator("xpath=..");

  const atRest = await message.boundingBox();
  const row = await page.locator(USER_ROW).first().boundingBox();
  expect(atRest).not.toBeNull();
  expect(row).not.toBeNull();
  expect(row!.y).toBeCloseTo(atRest!.y + atRest!.height, 0);

  await message.locator('[data-turn="user"]').hover();
  await page.waitForTimeout(150);
  const hovered = await message.boundingBox();
  // `boundingBox()` answers `{x, y, width, height}`, so `y` is the message's top edge.
  expect(hovered!.y).toBe(atRest!.y);
  expect(hovered!.height).toBe(atRest!.height);
});

test("the tooltip appears on hover, and goes away again", async ({ page }) => {
  await gotoScenario(page, "message-actions-at-rest");
  const copy = page.locator(`${USER_ROW} [data-testid='message-copy']`).first();
  await expect(page.getByRole("tooltip")).toHaveCount(0);

  await copy.locator('xpath=ancestor::*[@data-message-actions]/..').locator('[data-turn="user"]').hover();
  await copy.hover();
  // Delayed on purpose -- the point is that it does *not* appear the instant the pointer crosses.
  const tooltip = page.getByRole("tooltip");
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveText("Copy");

  // Moving the pointer onto the tooltip itself keeps it open.
  await tooltip.hover();
  await page.waitForTimeout(150);
  await expect(tooltip).toBeVisible();

  await page.mouse.move(0, 0);
  await expect(tooltip).toHaveCount(0);

  // In a dense toolbar, an open tooltip above one button does not block hovering its neighbor.
  const assistantCopy = page.locator(`${ASSISTANT_ROW} [data-testid='message-copy']`).last();
  const assistantBranch = page.locator(`${ASSISTANT_ROW} [data-testid='message-branch']`).last();
  await assistantCopy.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Copy");
  await assistantBranch.hover();
  await expect(page.getByRole("tooltip")).toContainText(/Branch/i);
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
});

test("the tooltip appears on keyboard focus too", async ({ page }) => {
  await gotoScenario(page, "message-actions-at-rest");
  const copy = page.locator(`${USER_ROW} [data-testid='message-copy']`).first();
  await copy.focus();
  // The half `title=` never did: a native tooltip has no focus state at all.
  await expect(page.getByRole("tooltip")).toHaveText("Copy");
});

test("the tooltip survives the pointer and the keyboard arriving in either order", async ({ page }) => {
  /*
    Hover and focus are independent channels, and the label stays up while *either* is active. Two
    orderings, because only one of them is the obvious one:

      focus -> hover  works by construction (focus opens it, and hover only ever opens);

      hover -> focus  is the one that broke, and it broke *silently*. Radix exempts focus landing on
                      a `PopoverTrigger` from being an "outside" dismissal, and an `Anchor` -- which
                      is what a tooltip on a button must use, since a `Trigger` would claim the
                      click -- leaves that ref null. So tabbing onto the very button the label
                      belongs to closed it, with both channels still engaged.
  */
  await gotoScenario(page, "message-actions-at-rest");
  const copy = page.locator(`${USER_ROW} [data-testid='message-copy']`).first();

  await copy.locator('xpath=ancestor::*[@data-message-actions]/..').locator('[data-turn="user"]').hover();
  await copy.hover();
  await expect(page.getByRole("tooltip")).toBeVisible();
  await copy.focus();
  await expect(copy).toBeFocused();
  await expect(page.getByRole("tooltip")).toBeVisible();

  // And an explicit dismiss still works, which is what the exemption above must not have swallowed.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
});

test("the branch tooltip says what branching from a prompt does", async ({ page }) => {
  await gotoScenario(page, "message-actions-at-rest");
  await page.locator(USER_ROW).first().locator("xpath=..").locator('[data-turn="user"]').hover();
  // The long form on purpose: on your own prompt a branch also pre-fills it to edit and resend,
  // which the reader has to be told before opening the dialog.
  await page.locator(`${USER_ROW} [data-testid='message-branch']`).first().hover();
  await expect(page.getByRole("tooltip")).toHaveText(/ready to edit and resend/);
});

test("both buttons are reachable by keyboard, in order", async ({ page }) => {
  await gotoScenario(page, "message-actions-at-rest");
  const copy = page.locator(`${USER_ROW} [data-testid='message-copy']`).first();
  await copy.focus();
  await expect(copy).toBeFocused();

  await page.keyboard.press("Tab");
  await expect(page.locator(`${USER_ROW} [data-testid='message-branch']`).first()).toBeFocused();
});

test("the row survives a long prompt and a narrow pane", async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 800 });
  await gotoScenario(page, "message-actions-narrow");
  const row = page.locator(USER_ROW).first();
  await row.locator("xpath=..").locator('[data-turn="user"]').hover();
  await expect(row).toBeVisible();
  expect(await hittable(page, `${USER_ROW} [data-testid='message-copy']`)).toBe(true);

  /*
    The tooltip must not be clipped by the transcript's scroll container, which is the reason it is
    portalled -- and the *branch* label is the one to test, not Copy: it is a full sentence in both
    locales, so it is the widest box this row can produce and the one most likely to be cut.

    Compared against the **clipping ancestor**, not the viewport. The pane here is 22rem (~352px)
    inside a 720px viewport, so a label clipped at the pane's edge still has entirely on-screen
    coordinates and would pass a viewport check -- which is precisely the bug being guarded. The
    transcript's scroll box is that ancestor, and it is found by walking up for the first element
    that actually clips horizontally.
  */
  await page.locator(`${USER_ROW} [data-testid='message-branch']`).first().hover();
  const tooltip = page.getByRole("tooltip");
  await expect(tooltip).toBeVisible();

  const measured = await page.evaluate(() => {
    const label = document.querySelector("[role='tooltip']");
    if (!label) return null;
    const box = label.getBoundingClientRect();
    // The nearest ancestor that would clip a descendant in the inline direction.
    let ancestor = label.parentElement;
    let clip = null;
    while (ancestor && ancestor !== document.documentElement) {
      const style = getComputedStyle(ancestor);
      if (style.overflowX !== "visible" || style.overflowY !== "visible") {
        clip = ancestor.getBoundingClientRect();
        break;
      }
      ancestor = ancestor.parentElement;
    }
    // A portalled label has no clipping ancestor in the document at all, which is the point: if one
    // is found, the label is inside it and must fit.
    return { box: { x: box.x, y: box.y, right: box.right, bottom: box.bottom }, clip: clip === null ? null : { x: clip.x, y: clip.y, right: clip.right, bottom: clip.bottom } };
  });
  expect(measured).not.toBeNull();
  expect(measured!.box.x).toBeGreaterThanOrEqual(0);
  expect(measured!.box.right).toBeLessThanOrEqual(page.viewportSize()!.width);
  if (measured!.clip) {
    expect(measured!.box.x).toBeGreaterThanOrEqual(measured!.clip.x);
    expect(measured!.box.right).toBeLessThanOrEqual(measured!.clip.right);
    expect(measured!.box.y).toBeGreaterThanOrEqual(measured!.clip.y);
    expect(measured!.box.bottom).toBeLessThanOrEqual(measured!.clip.bottom);
  }
});

test("the agent's answer keeps its own row", async ({ page }) => {
  /*
    The owner named the **user** message. The agent's row was already always-drawn before this change
    (`pinned`), and stays so -- this case is the guard against the tooltip work having quietly made it
    hover-gated in the other direction.
  */
  await gotoScenario(page, "message-actions-at-rest");
  const row = page.locator(ASSISTANT_ROW).last();
  await expect(row).toBeVisible();
  expect(await hittable(page, `${ASSISTANT_ROW} [data-testid='message-copy']`)).toBe(true);
  // The opacity assertion the user-row case carries, for the same reason: a hit test alone would
  // pass against an `opacity-0` row, which is exactly the regression this guards.
  expect(await row.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  // The short label here, not the user's sentence: the answer branches without pre-filling a prompt.
  await page.locator(`${ASSISTANT_ROW} [data-testid='message-branch']`).last().hover();
  await expect(page.getByRole("tooltip")).toHaveText("Branch in new chat");
});

test("the tooltips are the catalog's strings in Chinese", async ({ page }) => {
  /*
    The tooltip reuses `session.branch.*` rather than adding keys, so this is the guard that the
    reuse is real: if a later change swapped the labels for hard-coded English, the Chinese run would
    show it. The scenario is read in `zh-CN` the way `zh-locale.spec.ts` does it -- both the stored
    preference and the host language, because a scenario that does not go through `loadSettings()`
    resolves `"system"` against `navigator.language`.
  */
  await page.addInitScript(() => {
    localStorage.setItem("cadre.settings", JSON.stringify({ locale: "zh-CN" }));
    Object.defineProperty(navigator, "languages", { get: () => ["zh-CN", "zh"], configurable: true });
    Object.defineProperty(navigator, "language", { get: () => "zh-CN", configurable: true });
  });
  await gotoScenario(page, "message-actions-at-rest");
  await page.waitForFunction(() => document.documentElement.lang === "zh-CN", null, { timeout: 10_000 });

  await page.locator(USER_ROW).first().locator("xpath=..").locator('[data-turn="user"]').hover();
  await page.locator(`${USER_ROW} [data-testid='message-copy']`).first().hover();
  await expect(page.getByRole("tooltip")).toHaveText("复制");

  await page.locator(`${USER_ROW} [data-testid='message-branch']`).first().hover();
  await expect(page.getByRole("tooltip")).toHaveText("从这条消息之前分支到新对话，并预填这条消息以便编辑后重新发送");
});

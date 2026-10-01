/** Shared geometry for `composer-column*.spec.ts` (#1085): where the text column is, and the composer. */
import type { Locator, Page } from "@playwright/test";
import { expect } from "./_fixtures.js";

/** A pixel of rounding either way, and nothing that could hide a real inset (the old one was 8px). */
export const TOLERANCE = 1.5;

export interface Edges {
  left: number;
  right: number;
}

/** Every chat panel on the page, so a split is checked pane by pane rather than first-match. */
export const panels = (page: Page) => page.locator("[data-transcript-viewport]").locator("xpath=ancestor::*[.//*[@data-cadre-composer-root]][1]");

export async function edgesOf(target: Locator, what: string): Promise<Edges> {
  const box = await target.boundingBox();
  expect(box, `${what} has a layout box`).not.toBeNull();
  return { left: box!.x, right: box!.x + box!.width };
}

/**
 * The text column: a rendered round, with words in it.
 *
 * A round is a direct child of the scroll box and `max-w-chat`, so its box *is* the column - already
 * clear of the round rail, which is the scroll box's sibling, and of a classic scrollbar, which comes
 * out of the scroll box's content width. Not merely the scroll box's first child: that is the
 * window's zero-height marker, which is column-wide whether or not a single message rendered
 * (raised by the independent review).
 */
export async function column(panel: Locator): Promise<Edges> {
  const round = panel.locator("[data-transcript-viewport] > [data-round]").first();
  await expect(round, "a round rendered, with text in it").not.toBeEmpty();
  return edgesOf(round, "the first round");
}
/** The input box: the composer's card, which holds the chips, the field and the Send row. */
export const inputBox = (panel: Locator) => edgesOf(panel.locator("[data-cadre-composer-root] .cadre-composer-card").first(), "the composer card");

export function expectAligned(what: string, box: Edges, col: Edges): void {
  expect(Math.abs(box.left - col.left), `${what}: left edge ${box.left} vs column ${col.left}`).toBeLessThanOrEqual(TOLERANCE);
  expect(Math.abs(box.right - col.right), `${what}: right edge ${box.right} vs column ${col.right}`).toBeLessThanOrEqual(TOLERANCE);
}

/** This pane's Summary toggle: its own, or - in buddy mode, which portals the header - the page's one. */
async function toggleOf(page: Page, panel: Locator): Promise<Locator> {
  const own = panel.locator("[data-testid='summary-toggle']");
  return (await own.count()) > 0 ? own.first() : page.locator("[data-testid='summary-toggle']").first();
}

/**
 * Put this pane's Summary card in the given state, read off *its own* toggle's `aria-expanded` - not
 * off whether some card exists on the page, which in a split could be the other pane's (raised by the
 * independent review).
 */
export async function setCard(page: Page, panel: Locator, open: boolean): Promise<void> {
  const toggle = await toggleOf(page, panel);
  if (((await toggle.getAttribute("aria-expanded")) === "true") !== open) await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", open ? "true" : "false");
}

export interface Premise {
  /** How many chat panes the scenario puts on screen. */
  panes: number;
  /** The Summary card's mode: pinned beside the column (`wide`) or a popover over it (`narrow`). */
  mode: "wide" | "narrow";
}

/**
 * Every pane's column and composer agree, with that pane's card open and then closed.
 *
 * The premise is asserted first - the pane count and the card's mode - so a scenario that silently
 * lost its second pane, or fell from pinned to popover, cannot pass a case named for the other.
 */
export async function assertEveryPane(page: Page, premise: Premise): Promise<void> {
  await expect(panels(page)).toHaveCount(premise.panes);
  for (let i = 0; i < premise.panes; i += 1) {
    const panel = panels(page).nth(i);
    await expect(await toggleOf(page, panel), `pane ${i + 1} is in ${premise.mode} mode`).toHaveAttribute("data-mode", premise.mode);
    for (const open of [true, false]) {
      await setCard(page, panel, open);
      const col = await column(panel);
      expect(col.right - col.left, "the column has a width").toBeGreaterThan(200);
      expectAligned(`pane ${i + 1}, card ${open ? "open" : "closed"}`, await inputBox(panel), col);
    }
  }
}

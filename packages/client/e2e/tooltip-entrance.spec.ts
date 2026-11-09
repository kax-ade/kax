import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * A tooltip arrives **from its trigger**, along the side it landed on.
 *
 * The reported bug: the left rail's labels fell from the top of the window. Floating UI placed the
 * label with an inline `transform`, and the entrance keyframe animates `transform` from
 * `translate3d(0, 0, 0)` - so every label's first frame was at the window's top-left corner and it
 * travelled from there. In a real browser because the first painted frame is the whole bug, and jsdom
 * paints nothing.
 *
 * Each case reads the label's **first visible frame**: where it is, and which way it is still moving.
 */

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface FirstFrame {
  side: string;
  /** The label's box on its first visible frame, transform included. */
  tip: Rect;
  /** The trigger's box on that same frame, so a layout still settling cannot skew the comparison. */
  trigger: Rect;
  tx: number;
  ty: number;
  /** The opacity of every frame sampled while the label was still being measured. */
  measuringOpacities: number[];
}

async function firstFrame(page: Page, label: string): Promise<FirstFrame> {
  const selector = `[data-tooltip-anchor][data-tooltip-label="${label}"]`;
  const anchor = page.locator(selector).first();
  await anchor.scrollIntoViewIfNeeded();
  const box = (await anchor.boundingBox())!;
  const sampled = page.evaluate(({ selector, label }) => new Promise<FirstFrame>((resolve) => {
    const plain = (r: DOMRect): Rect => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    const measuringOpacities: number[] = [];
    const tick = () => {
      // A label still being measured sits at (0, 0), so it must not be seen there.
      for (const candidate of document.querySelectorAll<HTMLElement>('[role="tooltip"][data-state="measuring"]')) {
        if (candidate.textContent === label) measuringOpacities.push(Number(getComputedStyle(candidate).opacity));
      }
      // By its words rather than by `data-side`, so a build without the attribute still reaches the
      // position checks instead of waiting here for a marker it never writes.
      const tip = [...document.querySelectorAll<HTMLElement>('[role="tooltip"]')]
        .find((candidate) => candidate.textContent === label && candidate.dataset.state !== "measuring");
      if (tip === undefined) {
        requestAnimationFrame(tick);
        return;
      }
      const matrix = new DOMMatrix(getComputedStyle(tip).transform);
      resolve({
        side: tip.dataset.side ?? "",
        tip: plain(tip.getBoundingClientRect()),
        trigger: plain(document.querySelector(selector)!.getBoundingClientRect()),
        tx: matrix.m41,
        ty: matrix.m42,
        measuringOpacities,
      });
    };
    tick();
  }), { selector, label });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  return sampled;
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await gotoScenario(page, "buddy-session-only");
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
});

test("a rail label eases out to the right of its button, not down from the top", async ({ page }) => {
  const frame = await firstFrame(page, "Settings");
  // Beside the button on its very first frame: not in the corner, not above it.
  expect(frame.tip.left).toBeGreaterThan(frame.trigger.right - 8);
  expect(frame.tip.left).toBeLessThan(frame.trigger.right + 16);
  expect(frame.tip.bottom).toBeGreaterThan(frame.trigger.top);
  expect(frame.tip.top).toBeLessThan(frame.trigger.bottom);
  expect(frame.side).toBe("right");
  // Still to the left of where it settles, so it is moving left to right.
  expect(frame.tx).toBeLessThan(0);
  expect(frame.ty).toBe(0);
  expect(frame.measuringOpacities.every((opacity) => opacity === 0)).toBe(true);
});

test("reopening the same label starts beside its button again", async ({ page }) => {
  await firstFrame(page, "Settings");
  // Away long enough to close, then straight back: a stale position must not be reused for a frame.
  await page.mouse.move(800, 450);
  await expect(page.getByRole("tooltip", { name: "Settings" })).toHaveCount(0);
  const frame = await firstFrame(page, "Settings");
  expect(frame.tip.left).toBeGreaterThan(frame.trigger.right - 8);
  expect(frame.tip.left).toBeLessThan(frame.trigger.right + 16);
  expect(frame.tx).toBeLessThan(0);
  expect(frame.measuringOpacities.every((opacity) => opacity === 0)).toBe(true);
});

test("a label above its button rises out of it", async ({ page }) => {
  const frame = await firstFrame(page, "Send message");
  expect(frame.tip.bottom).toBeLessThan(frame.trigger.top + 8);
  expect(frame.tip.bottom).toBeGreaterThan(frame.trigger.top - 16);
  expect(frame.side).toBe("top");
  // Still below where it settles, so it is rising out of the button.
  expect(frame.ty).toBeGreaterThan(0);
  expect(frame.tx).toBe(0);
});

test("reduced motion fades a label in place", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const frame = await firstFrame(page, "Settings");
  // Still where it belongs - beside the button - only without the movement.
  expect(frame.tip.left).toBeGreaterThan(frame.trigger.right - 8);
  expect(frame.tip.left).toBeLessThan(frame.trigger.right + 16);
  expect(frame.tx).toBe(0);
  expect(frame.ty).toBe(0);
});

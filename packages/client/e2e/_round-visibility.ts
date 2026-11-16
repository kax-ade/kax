import { expect, type Page } from "@playwright/test";

/** Read the visible rounds and highlighted dots in the same browser frame. */
export function roundVisibility(page: Page): Promise<{ visible: string[]; current: string[] }> {
  return page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
    const view = viewport.getBoundingClientRect();
    const visible = [...viewport.querySelectorAll<HTMLElement>("[data-round]")]
      .filter((round) => {
        const box = round.getBoundingClientRect();
        return box.height > 0 && box.bottom > view.top && box.top < view.bottom;
      }).map((round) => round.getAttribute("data-round")!);
    const current = [...document.querySelectorAll("[data-round-dot-active]")]
      .map((dot) => dot.getAttribute("data-round-dot")!);
    return { visible, current };
  });
}

export async function expectVisibleRoundDots(page: Page): Promise<void> {
  await expect.poll(async () => {
    const { visible, current } = await roundVisibility(page);
    return visible.length > 0 && JSON.stringify(current) === JSON.stringify(visible);
  }).toBe(true);
}

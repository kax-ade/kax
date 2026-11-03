import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });
test.describe("fixed session gutters with classic scrollbars", () => {
    for (const width of [390, 1100, 1600]) {
      test(`session switching keeps all column edges fixed at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 720 });
        await gotoScenario(page, "session-fixed-gutters");
        await page.waitForSelector('[data-transcript-first-paint="visible"]');
        const read = () => page.evaluate(() => {
          const viewport = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
          const card = document.querySelector<HTMLElement>(".cadre-composer-card")!;
          const rail = document.querySelector<HTMLElement>("[data-round-nav-inline]")!;
          const rect = viewport.getBoundingClientRect();
          const style = getComputedStyle(viewport);
          const composer = card.getBoundingClientRect();
          return { left: rect.left + parseFloat(style.paddingLeft),
            right: rect.right - (viewport.offsetWidth - viewport.clientWidth) - parseFloat(style.paddingRight),
            cardLeft: composer.left, cardRight: composer.right,
            railLeft: rail.getBoundingClientRect().left, railWidth: rail.getBoundingClientRect().width,
            gutter: viewport.offsetWidth - viewport.clientWidth,
            overflow: viewport.scrollHeight > viewport.clientHeight };
        });
        const initial = await read();
        expect(initial.overflow).toBe(false);
        if (process.platform !== "darwin") expect(initial.gutter).toBeGreaterThan(0);
        await page.evaluate(() => {
          const samples: { left: number; right: number }[] = [];
          Object.assign(window, { __gutterSamples: samples });
          const sample = () => {
            const box = document.querySelector(".cadre-composer-card")?.getBoundingClientRect();
            if (box) samples.push({ left: box.left, right: box.right });
            if (samples.length < 240) requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        });
        for (const kind of ["long", "short", "empty", "long"]) {
          await page.getByRole("button", { name: `gutter-${kind}`, exact: true }).click();
          await page.waitForSelector('[data-transcript-first-paint="visible"]');
          const current = await read();
          expect(current.overflow).toBe(kind === "long");
          for (const edge of ["left", "right", "cardLeft", "cardRight", "railLeft", "railWidth", "gutter"] as const) {
            expect(Math.abs(current[edge] - initial[edge]), `${kind}: ${edge}`).toBeLessThanOrEqual(1);
          }
          expect(Math.abs(current.left - current.cardLeft)).toBeLessThanOrEqual(1);
          expect(Math.abs(current.right - current.cardRight)).toBeLessThanOrEqual(1);
        }
        const samples = await page.evaluate(() => (window as unknown as {
          __gutterSamples: { left: number; right: number }[];
        }).__gutterSamples);
        expect(samples.length).toBeGreaterThan(2);
        for (const sample of samples) {
          expect(Math.abs(sample.left - initial.cardLeft)).toBeLessThanOrEqual(1);
          expect(Math.abs(sample.right - initial.cardRight)).toBeLessThanOrEqual(1);
        }
        await page.screenshot({ path: `screenshots/session-fixed-gutters-${width}.png` });
      });
    }
  });

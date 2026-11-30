import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const mode of ["light", "dark"]) {
  test(`the Cadre mark fits its viewport in ${mode} mode`, async ({ page }) => {
    await gotoScenario(page, "workbench-shell", { query: { windowChrome: "right", mode } });
    const logo = page.getByRole("img", { name: "Gear Cadre", exact: true });
    await expect(logo).toBeVisible();
    await expect(logo.locator("[data-cadre-orbit], ellipse")).toHaveCount(0);
    await expect(logo.locator(".gear-cadre-logo-mark path")).toHaveCount(3);
    const dark = mode === "dark";
    await expect(logo.locator(".gear-cadre-logo-mark")).toHaveCSS("color", dark ? "rgb(255, 255, 255)" : "rgb(19, 29, 32)");
    await expect(logo.locator(".gear-cadre-logo-gear")).toHaveCSS("fill", dark ? "rgb(238, 245, 245)" : "rgb(19, 29, 32)");
    await expect(logo.locator(".gear-cadre-logo-cadre")).toHaveCSS("fill", dark ? "rgb(128, 234, 255)" : "rgb(10, 115, 144)");
    const pixels = await logo.locator(".gear-cadre-logo-mark").evaluate(async (element) => {
      // Check visible pixels rather than SVG path bounds to catch clipped artwork.
      const svg = element.cloneNode(true) as SVGSVGElement;
      svg.setAttribute("width", "256");
      svg.setAttribute("height", "256");
      svg.style.color = getComputedStyle(element).color;
      const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" }));
      try {
        const image = new Image();
        image.src = url;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 256;
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(image, 0, 0);
        const rgba = ctx.getImageData(0, 0, 256, 256).data;
        let ink = 0;
        let borderInk = 0;
        let leftGear = 0;
        let rightRing = 0;
        for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
          const alpha = rgba[(y * 256 + x) * 4 + 3];
          if (alpha > 128) {
            ink++;
            // Outside the central gear's extent, each region needs its own rendered component.
            if (x < 76) leftGear++;
            if (x > 190) rightRing++;
          }
          if (x < 2 || x > 253 || y < 2 || y > 253) borderInk += alpha;
        }
        return { ink, borderInk, leftGear, rightRing };
      } finally {
        URL.revokeObjectURL(url);
      }
    });
    expect(pixels.ink).toBeGreaterThan(5000);
    expect(pixels.borderInk).toBe(0);
    expect(pixels.leftGear).toBeGreaterThan(150);
    expect(pixels.rightRing).toBeGreaterThan(150);
    await logo.screenshot({ path: test.info().outputPath(`cadre-logo-${mode}.png`) });
  });
}

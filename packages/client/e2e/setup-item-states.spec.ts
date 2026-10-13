import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1280]) {
  for (const mode of ["light", "dark"]) {
    test(`runtime Item layout stays fixed across states in ${mode} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await gotoScenario(page, "settings-connection-node-runtime", { query: { mode } });
      const runtime = page.getByTestId("node-runtime-settings");
      const details = runtime.getByTestId("node-runtime-status");
      await expect(details).toContainText("Available");
      const rows = runtime.locator('[data-slot="item"]');
      const geometry = () => runtime.evaluate((node) => {
        const root = node.getBoundingClientRect();
        return { height: root.height, rows: [...node.querySelectorAll('[data-slot="item"]')].map((row) => {
          const rect = row.getBoundingClientRect();
          return { height: rect.height, y: rect.y - root.y };
        }) };
      });
      const initial = await geometry();
      expect(initial.rows.map((row) => row.height)).toEqual([64, 64, 64]);
      expect(await runtime.getByRole("radiogroup").evaluate((node) => getComputedStyle(node).borderTopWidth)).toBe("0px");
      expect(await rows.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).borderBottomColor))).toEqual(Array(3).fill("rgba(0, 0, 0, 0)"));
      for (const source of ["system", "custom", "bundled"]) {
        const row = runtime.locator(`[data-node-source="${source}"]`);
        const hint = row.locator("label span.truncate.text-muted-foreground[title]");
        await expect(hint).toBeVisible();
        expect((await hint.boundingBox())!.y).toBeCloseTo((await row.getByRole("radio").boundingBox())!.y - 2, 0);
      }
      await expect(runtime.getByLabel("node path", { exact: true })).toHaveCount(0);
      await runtime.getByRole("radio", { name: /^Path/ }).check();
      const path = runtime.getByLabel("node path", { exact: true });
      await path.fill(`/missing/${"long-directory/".repeat(12)}node`);
      await expect(details).toContainText("Not checked");
      expect(await geometry()).toEqual(initial);
      await path.press("Enter");
      await expect(details).toContainText("Unavailable");
      await expect(details).toContainText("Node executable was not found at this path.");
      await expect(details).not.toContainText("Using the system Node");
      expect(await geometry()).toEqual(initial);
      await path.focus();
      const focus = await path.evaluate((node) => {
        const style = getComputedStyle(node);
        return { border: style.borderTopWidth, outline: style.outlineWidth, offset: style.outlineOffset };
      });
      expect(focus).toEqual({ border: "1px", outline: "1px", offset: "-1px" });
      const checked = runtime.getByRole("radio", { name: /^Path/ });
      const radioPaint = () => checked.evaluate((node) => {
        const style = getComputedStyle(node);
        const dot = getComputedStyle(node, "::before");
        return { appearance: style.appearance, border: style.borderTopWidth, color: style.borderTopColor, dot: dot.transform };
      });
      await checked.focus();
      const focused = await radioPaint();
      await path.focus();
      expect(await radioPaint()).toEqual(focused);
      expect(focused.appearance).toBe("none");
      expect(focused.border).toBe("1px");
      await runtime.getByLabel("download node runtime").click();
      await expect(details).toContainText("Downloaded Node v22.12.0.");
      expect(await geometry()).toEqual(initial);
      await page.screenshot({ path: `screenshots/runtime-items-${mode}-${width}.png`, animations: "disabled" });
    });
  }
}

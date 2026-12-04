/** Real animation playback in the sandboxed upstream PBR renderer. */
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { openPluginEditor } from "./_plugin-menu.js";
import { gotoScenario } from "./_ready.js";

// Wide enough that buddy mode splits the two groups side by side, which is what these cases assert:
// below a 1448px editor area the right group stacks above the chat (`BUDDY_STACK_BELOW_PX`).
test.use({ viewport: { width: 1920, height: 800 } });

const EXAMPLES = [
  "assets/examples/01-orbital-engine.glb",
  "assets/examples/02-neon-bot.glb",
  "assets/examples/03-prismatic-bloom.glb",
] as const;

async function openViewer(page: Page): Promise<Locator> {
  await gotoScenario(page, "buddy-3d-previewer");
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  await openPluginEditor(page, "3D Asset Studio");
  const viewer = page.locator("[data-cadre-plugin-pane] iframe").contentFrame().getByTestId("3d-previewer");
  await expect(viewer).toHaveAttribute("data-pbr-ready", "1");
  await expect(viewer).toHaveAttribute("data-pbr-model", EXAMPLES[0]);
  await expect(viewer.getByRole("button", { name: "Pause animation", exact: true })).toBeVisible();
  return viewer;
}

async function selectModel(page: Page, viewer: Locator, model: string): Promise<void> {
  await page.locator("[data-cadre-plugin-pane] iframe").contentFrame()
    .getByRole("option", { name: new RegExp(model.replaceAll(".", "\\.")) }).click();
  await expect(viewer).toHaveAttribute("data-pbr-model", model);
  await expect(viewer).not.toHaveAttribute("data-pbr-error", /.+/);
}

async function animationTime(viewer: Locator): Promise<number> {
  return Number(await viewer.getByLabel("Animation time", { exact: true }).getAttribute("data-time"));
}

async function expectAdvance(viewer: Locator): Promise<void> {
  const before = await animationTime(viewer);
  await expect.poll(async () => Math.abs(await animationTime(viewer) - before)).toBeGreaterThan(0.15);
}

async function widenViewer(page: Page, viewer: Locator): Promise<void> {
  const before = (await viewer.boundingBox())!.width;
  const sash = page.locator(".monaco-workbench .part.editor .monaco-sash.vertical").first();
  const grip = await sash.boundingBox();
  expect(grip).not.toBeNull();
  const x = grip!.x + grip!.width / 2;
  const y = grip!.y + grip!.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 300, y, { steps: 10 });
  await page.mouse.up();
  await expect.poll(async () => (await viewer.boundingBox())!.width).toBeGreaterThan(before + 100);
}

test.describe("PBR model animations", () => {
  // On CI, four concurrent workbench boots and WebGL viewers exhausted the 30-second test budget.
  test.describe.configure({ mode: "default" });

  test("autoplays the first clip and freezes the rendered pose when paused", async ({ page }) => {
    const viewer = await openViewer(page);
    await expect(viewer.getByLabel("Animation clip", { exact: true })).toHaveValue("0");
    await expect(viewer.getByLabel("Playback speed", { exact: true })).toHaveValue("1");
    // A synchronous environment removes HDR arrival as a possible source of changed pixels.
    await viewer.locator('[data-env="room"]').click();
    const canvas = viewer.locator("canvas");
    const playing = await canvas.screenshot();
    await expectAdvance(viewer);
    expect((await canvas.screenshot()).equals(playing)).toBe(false);

    await viewer.getByRole("button", { name: "Pause animation", exact: true }).click();
    await expect(viewer.getByRole("button", { name: "Play animation", exact: true })).toBeVisible();
    const pausedTime = await animationTime(viewer);
    const paused = await canvas.screenshot();
    // This interval is the assertion: both the clock and actual pose must remain unchanged.
    await page.waitForTimeout(400);
    expect(await animationTime(viewer)).toBe(pausedTime);
    expect((await canvas.screenshot()).equals(paused)).toBe(true);
    await viewer.getByRole("button", { name: "Play animation", exact: true }).click();
    await expectAdvance(viewer);
    expect((await canvas.screenshot()).equals(paused)).toBe(false);
  });

  test("switches clips while paused, preserves the speed, and applies the selected rate", async ({ page }) => {
    const viewer = await openViewer(page);
    const clip = viewer.getByLabel("Animation clip", { exact: true });
    const speed = viewer.getByLabel("Playback speed", { exact: true });
    await expect.poll(() => clip.locator("option").count()).toBeGreaterThanOrEqual(2);
    await viewer.getByRole("button", { name: "Pause animation", exact: true }).click();
    await speed.selectOption("0.5");
    await clip.selectOption("1");
    await expect(viewer.getByRole("button", { name: "Play animation", exact: true })).toBeVisible();
    await expect(speed).toHaveValue("0.5");
    expect(await animationTime(viewer)).toBe(0);
    await page.waitForTimeout(250);
    expect(await animationTime(viewer)).toBe(0);

    const rate = async (value: string): Promise<number> => {
      await speed.selectOption(value);
      await clip.selectOption("0");
      await clip.selectOption("1");
      await viewer.getByRole("button", { name: "Play animation", exact: true }).click();
      const measured = await viewer.getByLabel("Animation time", { exact: true }).evaluate(async (output) => {
        const start = performance.now();
        const before = Number(output.getAttribute("data-time"));
        await new Promise((resolve) => setTimeout(resolve, 700));
        return (Number(output.getAttribute("data-time")) - before) / ((performance.now() - start) / 1000);
      });
      await viewer.getByRole("button", { name: "Pause animation", exact: true }).click();
      return measured;
    };
    const slow = await rate("0.5");
    const fast = await rate("2");
    expect(slow).toBeGreaterThan(0.1);
    expect(fast / slow).toBeGreaterThan(2.5);
    expect(fast / slow).toBeLessThan(5.5);
  });

  test("keeps the canvas aspect correct when its editor pane is resized", async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 900 });
    const viewer = await openViewer(page);
    const canvas = viewer.locator("canvas");
    const aspectError = () => canvas.evaluate((element: HTMLCanvasElement) => {
      const rect = element.getBoundingClientRect();
      return Math.abs(element.width / element.height - rect.width / rect.height);
    });
    await expect.poll(aspectError).toBeLessThan(0.01);
    const before = (await canvas.boundingBox())!.width;
    await widenViewer(page, viewer);
    await expect.poll(async () => (await canvas.boundingBox())!.width).toBeGreaterThan(before + 100);
    await expect.poll(aspectError).toBeLessThan(0.01);
    await expectAdvance(viewer);
  });

  test("keeps wrapped environment and animation controls separate in a narrow editor", async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 900 });
    const viewer = await openViewer(page);
    const canvas = viewer.locator("canvas");
    const grip = (await page.locator(".monaco-workbench .part.editor .monaco-sash.vertical").first().boundingBox())!;
    const x = grip.x + grip.width / 2;
    const y = grip.y + grip.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    // To a right group of a fixed width, whatever width the window started it at: narrow enough to
    // wrap the controls, wide enough that VS Code does not snap the group shut.
    const editor = (await page.locator(".monaco-workbench .part.editor").boundingBox())!;
    await page.mouse.move(editor.x + editor.width - 420, y, { steps: 10 });
    await page.mouse.up();
    await expect.poll(async () => (await canvas.boundingBox())!.width).toBeLessThan(220);
    // The renderer reserves space beside its canvas for wrapped controls.
    const stage = (await viewer.locator(".pbr-stage").boundingBox())!;
    expect(stage.width).toBeGreaterThan(190);
    await expect.poll(async () => {
      const env = (await viewer.locator(".pbr-render-envs").boundingBox())!;
      const animation = (await viewer.locator(".pbr-render-animation").boundingBox())!;
      return animation.y - (env.y + env.height);
    }).toBeGreaterThan(0);
    const controls = viewer.locator(".pbr-render-footer button, .pbr-render-footer select, .pbr-render-footer output");
    // Environment controls plus reset view, animation transport and output.
    await expect(controls).toHaveCount(11);
    for (const control of await controls.all()) {
      await expect(control).toBeVisible();
      const box = (await control.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(stage.x);
      expect(box.x + box.width).toBeLessThanOrEqual(stage.x + stage.width);
      expect(box.y).toBeGreaterThanOrEqual(stage.y);
      expect(box.y + box.height).toBeLessThanOrEqual(stage.y + stage.height);
    }
    await viewer.getByRole("button", { name: "Pause animation", exact: true }).click();
    await viewer.getByRole("button", { name: "Play animation", exact: true }).click();
    await expectAdvance(viewer);
  });

  for (const model of EXAMPLES) {
    test(`plays and captures ${model.split("/").at(-1)}`, async ({ page }) => {
      await page.setViewportSize({ width: 1920, height: 900 });
      const viewer = await openViewer(page);
      await widenViewer(page, viewer);
      if (model !== EXAMPLES[0]) await selectModel(page, viewer, model);
      await expect(viewer.getByRole("button", { name: "Pause animation", exact: true })).toBeVisible();
      await expect.poll(() => viewer.getByLabel("Animation clip", { exact: true }).locator("option").count())
        .toBeGreaterThanOrEqual(2);
      await expectAdvance(viewer);
      await viewer.getByRole("button", { name: "Pause animation", exact: true }).click();
      const name = model.split("/").at(-1)!.replace(/^\d+-/, "").replace(".glb", "");
      await page.screenshot({ path: `screenshots/pbr-${name}.png`, fullPage: false });
    });
  }

  test("resets playback for a new model and omits animation controls for static models", async ({ page }) => {
    const viewer = await openViewer(page);
    await viewer.getByRole("button", { name: "Pause animation", exact: true }).click();
    await viewer.getByLabel("Animation clip", { exact: true }).selectOption("1");
    await viewer.getByLabel("Playback speed", { exact: true }).selectOption("2");
    await selectModel(page, viewer, EXAMPLES[1]);
    await expect(viewer.getByLabel("Animation clip", { exact: true })).toHaveValue("0");
    await expect(viewer.getByLabel("Playback speed", { exact: true })).toHaveValue("1");
    await expect(viewer.getByRole("button", { name: "Pause animation", exact: true })).toBeVisible();
    await expectAdvance(viewer);

    for (const model of ["assets/models/crate.glb", "assets/models/robot/robot.gltf"]) {
      await selectModel(page, viewer, model);
      await expect(viewer.locator(".pbr-render-animation")).toHaveCount(0);
      await expect(viewer.locator("canvas")).toBeVisible();
    }
  });
});

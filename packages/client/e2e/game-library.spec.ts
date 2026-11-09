import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import type { Page, FrameLocator } from "@playwright/test";
import { starterFiles } from "@cadre/game-library-plugin/model";
async function allow(page: Page) { await page.getByRole("dialog").getByRole("button", { name: "Allow once", exact: true }).click(); }
async function trust(view: FrameLocator) { await view.getByRole("checkbox").check(); }
test("starter preview shows exact writes and creates only after explicit trust", async ({ page }) => {
  await gotoScenario(page, "game-library-dark"); const view = page.frameLocator('iframe[title="Game Library"]');
  await view.getByLabel("Game title", { exact: true }).fill("Rooftop rain garden"); await view.getByLabel("Starter", { exact: true }).selectOption("web-3d");
  await view.getByRole("button", { name: "Review new game", exact: true }).click();
  await expect(view.getByRole("button", { name: "Create game", exact: true })).toBeDisabled();
  await expect(view.getByText("game.js", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.__gameLibraryFixture!.writes)).toEqual([]);
  await view.getByRole("region", { name: "Folder review", exact: true }).evaluate(element => scrollTo(0, (element as HTMLElement).offsetTop)); await page.screenshot({ path: "screenshots/game-library-review.png" });
  await trust(view); await view.getByRole("button", { name: "Create game", exact: true }).click(); await allow(page);
  await expect(view.getByRole("heading", { name: "Rooftop rain garden", exact: true })).toBeVisible();
  const state = await page.evaluate(() => window.__gameLibraryFixture!); expect(state.writes.some(path => path.endsWith("game.js"))).toBe(true); expect(state.writes.some(path => path.endsWith("project.godot"))).toBe(false); expect(state.draft).toBeUndefined();
  const manifest = JSON.parse(Object.entries(state.files).find(([path]) => path.endsWith(".cadre-game.json"))![1]); expect(manifest.origin.starter).toBe("web-3d");
  await view.locator("body").evaluate(() => scrollTo(0, 0)); await page.screenshot({ path: "screenshots/game-library-dark.png" });
  await view.getByRole("heading", { name: "Rooftop rain garden", exact: true }).evaluate(element => scrollTo(0, element.closest("article")!.offsetTop)); await page.screenshot({ path: "screenshots/game-library-card.png" });
});
test("original browser starters draw a movable 2D player and a real WebGL cube", async ({ page }) => {
  for (const starter of ["web-2d", "web-3d"] as const) {
    const files = starterFiles(starter, { version: 1, id: "smoke-game", title: "Smoke game", engine: "web", notes: "NOTES.md", references: [], origin: { kind: "starter", starter } });
    const errors: string[] = [];
    const onError = (error: Error) => errors.push(error.message);
    page.on("pageerror", onError);
    await page.setContent(files["index.html"]!.replace('<script src="game.js"></script>', `<script>${files["game.js"]!}</script>`));
    await expect.poll(() => page.locator("canvas").evaluate(canvas => new Promise<number>(resolve => requestAnimationFrame(() => {
      const copy = document.createElement("canvas"); copy.width = 960; copy.height = 600;
      const context = copy.getContext("2d")!; context.drawImage(canvas as HTMLCanvasElement, 0, 0);
      const pixels = context.getImageData(0, 0, 960, 600).data;
      let colored = 0;
      for (let index = 0; index < pixels.length; index += 4) if (pixels[index + 1]! > 100 && pixels[index + 2]! > 100) colored++;
      resolve(colored);
    })))).toBeGreaterThan(500);
    if (starter === "web-2d") {
      const canvas = page.locator("canvas"); await canvas.click({ position: { x: 150, y: 150 } });
      await expect.poll(() => canvas.evaluate(element => {
        const canvas = element as HTMLCanvasElement, pixel = canvas.getContext("2d")!.getImageData(150 * 960 / canvas.getBoundingClientRect().width, 150 * 600 / canvas.getBoundingClientRect().height, 1, 1).data;
        return pixel[1];
      })).toBeGreaterThan(150);
    }
    expect(errors).toEqual([]); page.off("pageerror", onError);
    // A new document releases the previous starter's animation loop and WebGL context.
    await page.goto("about:blank");
  }
});
test("adoption keeps notes and nested repos, title-only rename and unlist restore identity", async ({ page }) => {
  await gotoScenario(page, "game-library-light"); const view = page.frameLocator('iframe[title="Game Library"]');
  await view.getByLabel("Existing game folder", { exact: true }).fill("/games/existing"); await view.getByRole("button", { name: "Inspect folder", exact: true }).click();
  await expect(view.getByText("/games/existing/vendor", { exact: true })).toBeVisible(); await expect(view.getByText("/games/.claude", { exact: true })).toBeVisible();
  await trust(view); await view.getByRole("button", { name: "Add to library", exact: true }).click(); await allow(page);
  await expect(view.getByRole("heading", { name: "existing", exact: true })).toBeVisible();
  await view.getByText("Manage game", { exact: true }).click(); await view.getByLabel("Display title", { exact: true }).fill("My renamed game"); await view.getByRole("button", { name: "Rename title", exact: true }).click();
  await expect(view.getByRole("heading", { name: "My renamed game", exact: true })).toBeVisible();
  const before = await page.evaluate(() => window.__gameLibraryFixture!); expect(before.files["/games/existing/NOTES.md"]).toBe("Keep my notes"); expect(before.files["/games/existing/project.godot"]).toBe("; original game"); expect(before.directories).toContain("/games/existing/vendor/.git"); expect(JSON.parse(before.files["/games/existing/.cadre-game.json"]!).title).toBe("existing");
  await view.getByText("Manage game", { exact: true }).click(); await view.getByRole("button", { name: "Unlist game", exact: true }).click(); await expect(view.getByRole("heading", { name: "My renamed game", exact: true })).toHaveCount(0);
  await view.getByRole("button", { name: "Show unlisted", exact: true }).click(); await view.getByRole("button", { name: "Restore to library", exact: true }).click(); await view.getByRole("button", { name: "Show library", exact: true }).click();
  await expect(view.getByRole("heading", { name: "My renamed game", exact: true })).toBeVisible(); await view.locator("body").evaluate(() => scrollTo(0, 0)); await page.screenshot({ path: "screenshots/game-library-light.png" });
  await page.setViewportSize({ width: 760, height: 800 }); expect(await view.locator("body").evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await page.screenshot({ path: "screenshots/game-library-narrow.png" });
  await view.getByRole("button", { name: "Open chat", exact: true }).click(); await trust(view); await view.getByRole("button", { name: "Prepare game chat", exact: true }).click(); await allow(page);
  await expect.poll(() => page.evaluate(() => window.__gameLibraryFixture!.draft?.path)).toBe("/games/existing"); expect(await page.evaluate(() => window.__cadreScenario?.sent.some(command => command.type === "session.spawn" || command.type === "session.input"))).toBe(false);
  await view.getByText("Manage game", { exact: true }).click();
  const png = await page.evaluate(() => { const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1; const context = canvas.getContext("2d")!; context.fillStyle = "#79d5be"; context.fillRect(0, 0, 1, 1); return canvas.toDataURL("image/png").split(",")[1]!; });
  await view.locator('input[type="file"]').setInputFiles({ name: "cover.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  await expect(view.getByRole("img", { name: "My renamed game cover", exact: true })).toBeVisible();
  expect(await view.getByRole("img", { name: "My renamed game cover", exact: true }).evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1);
});
test("real IndexedDB serializes metadata, persists covers and isolates viewers", async ({ page }) => {
  await page.goto("/scenarios.html");
  const result = await page.evaluate(async () => {
    const path = "/src/plugins/gameLibraryStore.ts", { IndexedLibraryRepository } = await import(path), repo = new IndexedLibraryRepository();
    const scope = "library-storage-fixture";
    const results = await Promise.allSettled([repo.update(scope, 0, (row: { library: { defaultDirectory?: string } }) => { row.library.defaultDirectory = "/games"; }), repo.update(scope, 0, (row: { library: { defaultDirectory?: string } }) => { row.library.defaultDirectory = "/stale"; })]);
    const latest = await repo.read(scope); await repo.update(scope, latest.library.revision, (row: { covers: Record<string, unknown> }) => { row.covers.one = { mime: "image/png", bytes: new Uint8Array([9, 8, 7]) }; });
    const fresh = await new IndexedLibraryRepository().read(scope), other = await repo.read("other-viewer"); return { results: results.map(row => row.status), directory: fresh.library.defaultDirectory, bytes: Array.from(fresh.covers.one.bytes), other: other.library.games };
  });
  expect(result).toEqual({ results: ["fulfilled", "rejected"], directory: "/games", bytes: [9, 8, 7], other: [] });
});
test("recovery dismissal forgets only its notice and keeps partial files", async ({ page }) => {
  await gotoScenario(page, "game-library-dark"); const view = page.frameLocator('iframe[title="Game Library"]');
  await page.evaluate(() => { window.__gameLibraryFixture!.failNextWrite = true; });
  await view.getByRole("button", { name: "Review new game", exact: true }).click(); await trust(view);
  await view.getByRole("button", { name: "Create game", exact: true }).click(); await allow(page);
  await expect(view.getByText("A creation or adoption may be incomplete", { exact: true })).toBeVisible();
  const before = await page.evaluate(() => window.__gameLibraryFixture!);
  const retained = before.directories.at(-1)!; expect(retained).toContain("My-first-game-");
  await view.locator("body").evaluate(() => scrollTo(0, 0)); await page.screenshot({ path: "screenshots/game-library-recovery.png" });
  await view.getByRole("button", { name: "Dismiss notice and keep files", exact: true }).click();
  await expect(view.getByText("A creation or adoption may be incomplete", { exact: true })).toHaveCount(0);
  await expect(view.getByRole("button", { name: "Create game", exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => window.__gameLibraryFixture!.directories)).toEqual(before.directories);
  expect(await page.evaluate(() => window.__gameLibraryFixture!.files)).toEqual(before.files);
});

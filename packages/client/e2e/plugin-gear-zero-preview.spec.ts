import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ locale: "zh-CN" });

for (const width of [1280, 720, 390]) test(`source identity, destination and private result at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1100 });
  await gotoScenario(page, "buddy-gear-zero-sync");
  const iframe = page.locator('iframe[title="Gear Zero Sync"]'), view = iframe.contentFrame();
  await iframe.evaluate((el, width) => el.style.setProperty("width", `${width}px`, "important"), width);
  await view.locator("#upload-open").click();
  await expect(view.locator("#target-summary")).toBeVisible();
  await page.evaluate(() => window.__gearZeroSyncFixture!({ projectId: "graveyard-preview", title: "GRAVEYARD SHIFT", titleHint: "graveyard-shift", configured: false,
    presentation: { title: "GRAVEYARD SHIFT", language: "en", description: "Protect the graveyard.", localizedTitles: {}, detectedFrom: "project.godot", supportedLanguages: ["zh", "en", "zh-Hant", "es", "ja", "ko"] },
    phase: "idle", binding: undefined, head: undefined, build: { kind: "godot", outputDir: "build" },
  }, false));
  await view.locator("#inspect").click();
  await expect(view.locator("#project-name")).toHaveText("graveyard-shift");
  await expect(view.locator("#title")).toHaveValue("GRAVEYARD SHIFT");
  await expect(view.locator("#current-path")).toHaveText("graveyard-shift");
  await expect(view.locator("#project-relative")).toHaveText("工作区相对路径：.");
  await expect(view.locator("#supported-languages")).toContainText("6 种语言");
  await expect(view.locator("#advanced")).not.toHaveAttribute("open", "");
  await expect(view.locator("#mode-create")).toBeVisible();
  await view.locator("#mode-create").check();
  await expect(view.locator("#preview-target")).toContainText("新建私有项目 · GRAVEYARD SHIFT");
  await expect(view.locator("#preview-files")).toHaveText("5 个源码文件 · 5.0 KiB");
  await expect(view.locator("#preview-excluded")).toContainText("38 个文件");
  await expect(view.locator("#upload-preview")).toContainText("先构建 Web，再上传源码与私有试玩；构建失败不会上传，不发布公开游戏。");
  await expect(view.locator("#upload")).toBeEnabled();
  for (const id of ["cancel", "resume", "diagnostics"]) await expect(view.locator(`#${id}`)).toBeHidden();
  await view.locator("#configuration").evaluate(el => el.scrollIntoView({ block: "start" }));
  await iframe.screenshot({ path: `screenshots/zero-sync-root-${width}.png` });
  await view.locator("#browse").click();
  await expect(view.locator("#directory-path")).toHaveText("工作区根目录（graveyard-shift）");
  await expect(view.locator("#directory-list button")).toHaveCount(3);
  await iframe.screenshot({ path: `screenshots/zero-sync-directories-${width}.png` });
  await view.locator("#directory-cancel").click();

  await expect(view.locator("#upload")).toBeEnabled();
  await view.locator("#sync-operations").evaluate(el => el.scrollIntoView({ block: "start" }));
  await iframe.screenshot({ path: `screenshots/zero-sync-preview-${width}.png` });
  await view.locator("#upload").click();
  await expect(view.locator("#overwrite-review")).toBeVisible();
  await expect(view.locator("#overwrite-target")).toContainText("GRAVEYARD SHIFT");
  await expect(view.locator("#overwrite-scope")).toContainText("5 个源码文件");
  await view.locator("#overwrite-cancel").click();
  await expect(view.locator("#overwrite-review")).toBeHidden();
  await view.locator("#mode-existing").check();
  await expect(view.locator("#existing-game option")).toHaveCount(3);
  await view.locator("#existing-game").selectOption("game_cloud_cube");
  await expect(view.locator("#preview-target")).toContainText("Color Cube · game_cloud_cube · Staging");
  await view.locator("#upload").click();
  await view.locator("#overwrite-confirm").click();
  await expect(view.locator("#binding-name")).toHaveText("Color Cube");
  await expect(view.locator("#project-mode")).toBeHidden();
  await expect(view.locator("#binding-detail")).toContainText("game_cloud_cube · 环境：Staging");
  await view.locator("#target-summary").scrollIntoViewIfNeeded();
  await iframe.screenshot({ path: `screenshots/zero-sync-bound-${width}.png` });
  await page.evaluate(() => window.__gearZeroSyncFixture!({ phase: "ready", action: "push", serverStatus: "ready", head: "new-source-head",
    binding: { gameId: "game_cloud_cube", title: "Color Cube", roomPath: "/coop/cube", versionId: "v12" },
  }, false));
  await expect(view.locator("#version")).toContainText("私有试玩版本 v12");
  await expect(view.locator("#open-result")).toBeVisible();
  await view.locator("#open-result").scrollIntoViewIfNeeded();
  await iframe.screenshot({ path: `screenshots/zero-sync-result-${width}.png` });
  expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

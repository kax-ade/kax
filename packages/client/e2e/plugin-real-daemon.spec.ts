/**
 * Asset Studio's browser-to-real-daemon seam.
 *
 * The scenario suite owns layout and restoration with deterministic in-page answers. This test
 * owns the gap that suite intentionally cannot: a click in the shipped Asset Studio document goes
 * through its MessageChannel bridge, the real Rust daemon, the supervised service child and the
 * on-disk project store, then returns pixels and a real browser download to the iframe.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { startDistServer, type DistServer } from "./_dist-server.js";
import {
  control,
  startDaemon,
  type DaemonControl,
  type RunningDaemon,
} from "../src/test-support/rust-daemon.js";

const SESSION_NAME = "Asset Studio real service";

let dist: DistServer;
let daemon: RunningDaemon | undefined;
let ctl: DaemonControl | undefined;
const scratch: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  dist = await startDistServer();
});

test.afterAll(async () => {
  await dist.close();
});

test.afterEach(async () => {
  ctl?.close();
  ctl = undefined;
  await daemon?.stop();
  daemon = undefined;
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
});

async function boot(page: Page, projectOnly: boolean): Promise<void> {
  test.setTimeout(300_000);
  const cwd = mkdtempSync(join(tmpdir(), "cadre-asset-ui-workspace-"));
  const stateDir = mkdtempSync(join(tmpdir(), "cadre-asset-ui-state-"));
  scratch.push(cwd, stateDir);
  // A store an earlier build wrote under the upstream default. The service's first call to this
  // workspace must move it into `.cadre/asset-studio/` -- the marker file below is what proves the
  // move happened, since the studio would create an empty store either way.
  mkdirSync(join(cwd, ".dsh", "asset-studio", "projects"), { recursive: true });
  writeFileSync(join(cwd, ".dsh", "asset-studio", "index.json"), JSON.stringify({ formatVersion: 1, projects: [] }));
  writeFileSync(join(cwd, ".dsh", "asset-studio", "projects", ".migrated-from-dsh"), "");
  // Deterministic is the real built-in image pipeline, with no network or credential dependency.
  writeFileSync(join(stateDir, "asset-studio.json"), JSON.stringify({ provider: "deterministic" }));

  daemon = await startDaemon({
    stateDir,
    fake: { keepOpen: true },
  });
  ctl = await control(daemon.url);
  if (projectOnly) {
    ctl.send({ type: "project.add", machineId: "local", path: cwd, requestId: "standalone-project" });
    await expect.poll(() => ctl!.events().some((event) => event.type === "project.lifecycle")).toBe(true);
    expect(await ctl.sessions()).toHaveLength(0);
  } else {
    ctl.send({ type: "session.spawn", machineId: "local", vendor: "claude", cwd, args: {} });
    await expect.poll(async () => (await ctl!.sessions()).length, { timeout: 60_000 }).toBe(1);
    const sessionId = (await ctl.sessions())[0]!.sessionId as string;
    ctl.send({ type: "session.rename", sessionId, name: SESSION_NAME });
    await expect.poll(
      async () => (await ctl!.sessions()).find((session) => session.sessionId === sessionId)?.name,
      { timeout: 20_000 },
    ).toBe(SESSION_NAME);
  }

  const settings = {
    daemonUrl: daemon.url,
    userId: "asset-ui-user",
    name: "Asset UI User",
    themeId: "quiet-editorial",
    themeMode: "dark",
    servers: [],
    pinnedWorkspaces: [],
  };
  await page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key as string, value as string),
    ["cadre.settings", JSON.stringify(settings)] as const,
  );
  await page.goto(`${dist.origin}/index.html`);

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats).toBeVisible({ timeout: 30_000 });
  if (!projectOnly) await chats.getByRole("button", { name: `open session ${SESSION_NAME}, running,`, exact: false }).click();
}

for (const projectOnly of [false, true]) test(`${projectOnly ? "project without chats" : "session"}: installs, uses and uninstalls Asset Studio through the real supervised service`, async ({ page }) => {
  await boot(page, projectOnly);

  await page.getByRole("button", { name: "Plugin Store" }).click();
  const pluginStore = page.getByRole("region", { name: "Plugin Store" });
  await expect(pluginStore).toBeVisible();
  await pluginStore.getByRole("button", { name: "Install Asset Studio" }).click();
  await expect(pluginStore.getByText("Installed", { exact: true })).toBeVisible();
  await pluginStore.getByRole("button", { name: "Open Asset Studio" }).click();

  const frame = page.locator("[data-cadre-plugin-pane] iframe");
  await expect(frame).toHaveCount(1);
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-downloads");
  const studio = frame.contentFrame().getByTestId("asset-studio");
  await expect(studio).toBeVisible({ timeout: 30_000 });
  // The responsive top bar hides this label at the buddy pane's narrow width; its text still
  // records that the real service answered readiness before generation is attempted.
  await expect(studio.getByText("Provider ready")).toHaveText("Provider ready");
  await expect(studio.locator(".project-switcher select option")).toHaveText(["My Game Assets"]);

  await studio.locator(".canvas-empty-actions").getByRole("button", { name: "Create asset" }).click();
  await studio.getByTestId("create-prompt").fill("a small red potion for a pixel RPG");
  await studio.getByTestId("composer").getByRole("button", { name: "Create asset", exact: true }).click();

  await expect(studio.locator(".operation-card.completed")).toHaveCount(1, { timeout: 60_000 });
  const nodeImage = studio.locator(".asset-node-media img");
  await expect(nodeImage).toHaveCount(1);
  await expect.poll(async () => await nodeImage.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

  await studio.locator(".react-flow__node").first().dblclick();
  const details = studio.getByTestId("asset-details-dialog");
  await expect(details).toBeVisible();
  await details.getByRole("button", { name: "Edit", exact: true }).click();
  await studio.getByTestId("edit-prompt").fill("make the stopper gold");
  await studio.getByTestId("edit-submit").click();
  await expect(studio.locator(".operation-card.completed")).toHaveCount(2, { timeout: 60_000 });

  // Open the source details again and drive the host's real download helper from the sandbox.
  await studio.locator(".react-flow__node").first().dblclick();
  const downloadPromise = page.waitForEvent("download");
  await studio.getByTestId("asset-details-dialog").getByRole("button", { name: "Download original" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.png$/);
  const downloadedPath = await download.path();
  expect(downloadedPath).not.toBeNull();
  expect(existsSync(downloadedPath!)).toBe(true);
  // The details dialog stays open after a download and its backdrop covers the project menu.
  await studio.getByTestId("asset-details-dialog").getByRole("button", { name: /close/i }).click();
  await expect(studio.getByTestId("asset-details-dialog")).toHaveCount(0);

  // The frame's own prompt/confirm dialog is appended to the frame's body, beside the studio's root.
  const dialog = frame.contentFrame().getByTestId("cadre-frame-dialog");

  // Upload: the host stages the bytes under `.cadre/asset-studio/.import-tmp/` (creating that
  // directory -- a fresh workspace has none) and the service imports the staged path.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  // The create and the edit above each put a node on the canvas; the import is the third.
  await studio.locator('input[type="file"]').setInputFiles({ name: "tiny.png", mimeType: "image/png", buffer: png });
  await expect(studio.locator(".react-flow__node")).toHaveCount(3, { timeout: 30_000 });

  // Rename and New, both `window.prompt` upstream, both answered by the frame's dialog.
  await studio.getByRole("button", { name: "Project actions" }).click();
  await studio.getByRole("menuitem", { name: "Rename" }).click();
  await dialog.getByRole("textbox").fill("Renamed Assets");
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(studio.locator(".project-switcher select option")).toHaveText(["Renamed Assets"]);
  await studio.getByRole("button", { name: "Project actions" }).click();
  await studio.getByRole("menuitem", { name: /New/ }).click();
  await dialog.getByRole("textbox").fill("Second Project");
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(studio.locator(".project-switcher select option")).toHaveText(["Second Project", "Renamed Assets"]);

  // Archive (`window.confirm` upstream) takes the current project -- the one just created -- out of the list.
  await studio.getByRole("button", { name: "Project actions" }).click();
  await studio.getByRole("menuitem", { name: "Archive" }).click();
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(studio.locator(".project-switcher select option")).toHaveText(["Renamed Assets"]);

  // Remove from canvas asks for confirmation. Upstream uses `window.confirm`, which a sandboxed
  // frame ignores and wry's WebKit view cannot show; the frame answers with its own dialog
  // (`scripts/plugin-frame-upstream.mjs`), and a real removal is the proof the patch took.
  // Last, because its "Removed … Undo" toast sits where the project menu opens.
  await expect(studio.locator(".react-flow__node")).toHaveCount(3);
  await studio.locator(".react-flow__node").first().dblclick();
  await studio.getByTestId("asset-details-dialog").getByRole("button", { name: "Remove from canvas" }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(studio.locator(".react-flow__node")).toHaveCount(2);


  // The upstream package's own on-disk format, under CADRE's own directory: the legacy store seeded
  // in `boot` was moved here entry by entry, and the emptied `.dsh/` is gone.
  expect(existsSync(join(scratch[0]!, ".cadre", "asset-studio", "projects", ".migrated-from-dsh"))).toBe(true);
  expect(existsSync(join(scratch[0]!, ".dsh"))).toBe(false);

  await page.getByRole("button", { name: "Plugin Store" }).click();
  await expect(pluginStore).toBeVisible();
  await pluginStore.getByRole("button", { name: "Uninstall Asset Studio" }).click();
  await expect(pluginStore.getByRole("button", { name: "Install Asset Studio" })).toBeVisible();
  await expect(frame).toHaveCount(0);
  // Disabling the plugin closes its UI and service, but the user's upstream-format data remains.
  expect(existsSync(join(scratch[0]!, ".cadre", "asset-studio", "projects"))).toBe(true);
});

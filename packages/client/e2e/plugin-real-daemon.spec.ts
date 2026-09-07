/**
 * Asset Studio's browser-to-real-daemon seam.
 *
 * The scenario suite owns layout and restoration with deterministic in-page answers. This test
 * owns the gap that suite intentionally cannot: a click in the shipped Asset Studio document goes
 * through its MessageChannel bridge, the real Rust daemon, the supervised service child and the
 * on-disk project store, then returns pixels and a real browser download to the iframe.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canvasPixels, drawPixel, decodePng } from "./_aseprite.js";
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
  writeFileSync(join(cwd, "tiny.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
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

for (const projectOnly of [false, true]) test(`${projectOnly ? "project without chats" : "session"}: edits and generates 2D resources through the real supervised service`, async ({ page }) => {
  await boot(page, projectOnly);
  await page.getByRole("button", { name: "Plugin Store" }).click();
  const store = page.getByRole("region", { name: "Plugin Store" });
  await store.getByRole("button", { name: "Install 2D Asset Studio" }).click();
  await expect(store.getByRole("button", { name: "Install Pixel Studio" })).toHaveCount(0);
  await store.getByRole("button", { name: "Open 2D Asset Studio" }).click();
  const frame = page.locator("[data-cadre-plugin-pane] iframe");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-downloads");
  const view = frame.contentFrame(), studio = view.getByTestId("asset-studio"), canvas = view.getByLabel("Pixel canvas", { exact: true });
  await expect(canvas).toBeVisible({ timeout: 30_000 });
  await view.getByLabel("Brush color", { exact: true }).fill("#ff007f");
  await drawPixel(canvas, 0, 0);
  const edited = await canvasPixels(canvas);
  await expect(studio.locator(".studio2d-footer")).toContainText("Draft saved");
  await view.getByRole("button", { name: "Save", exact: true }).click();
  await expect(studio.locator(".studio2d-footer")).toContainText("Source saved", { timeout: 30000 });
  expect((await decodePng(page, readFileSync(join(scratch[0]!, "tiny.png")))).pixels).toEqual(edited);
  await view.getByRole("button", { name: "AI & History", exact: true }).click();
  await view.getByLabel("Generation mode").selectOption("create");
  await view.getByLabel("AI prompt").fill("a small red potion for a pixel RPG");
  await view.getByRole("button", { name: "Create candidate", exact: true }).click();
  await expect(view.getByAltText("AI candidate")).toBeVisible({ timeout: 60_000 });
  expect(await canvasPixels(canvas)).toEqual(edited);
  await view.getByRole("button", { name: "Open as new", exact: true }).click();
  await expect(studio.locator(".studio2d-savebar")).toContainText("candidate-");
  await view.getByRole("button", { name: "AI & History", exact: true }).click();
  const exported = page.waitForEvent("download");
  await view.getByRole("button", { name: "Export .aseprite", exact: true }).click();
  expect((await exported).suggestedFilename()).toMatch(/\.aseprite$/);
  await view.getByRole("button", { name: "Save", exact: true }).click();
  const dialog = view.getByTestId("cadre-frame-dialog");
  await dialog.getByRole("textbox").fill("potion.png");
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(studio.locator(".studio2d-footer")).toContainText("Source saved", { timeout: 30000 });
  expect(existsSync(join(scratch[0]!, "potion.png"))).toBe(true);
  expect(existsSync(join(scratch[0]!, ".cadre", "asset-studio", "projects", ".migrated-from-dsh"))).toBe(true);
  expect(existsSync(join(scratch[0]!, ".dsh"))).toBe(false);
  await page.getByRole("button", { name: "Plugin Store" }).click();
  await store.getByRole("button", { name: "Uninstall 2D Asset Studio" }).click();
  await expect(store.getByRole("button", { name: "Install 2D Asset Studio" })).toBeVisible();
  await expect(frame).toHaveCount(0);
  expect(existsSync(join(scratch[0]!, ".cadre", "asset-studio", "documents"))).toBe(true);
});

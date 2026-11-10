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
import { canvasPixels, drawPixel, decodePng } from "./_pixels.js";
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { startDistServer, type DistServer } from "./_dist-server.js";
import {
  control,
  interceptingProxy,
  startDaemon,
  type DaemonControl,
  type InterceptingProxy,
  type RunningDaemon,
} from "../src/test-support/rust-daemon.js";

const SESSION_NAME = "Asset Studio real service";

let dist: DistServer;
let daemon: RunningDaemon | undefined;
let ctl: DaemonControl | undefined;
let proxy: InterceptingProxy | undefined;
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
  await proxy?.close();
  proxy = undefined;
  ctl = undefined;
  await daemon?.stop();
  daemon = undefined;
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
});

async function boot(page: Page, projectOnly: boolean, ended = false, installedPlugins?: readonly string[]): Promise<void> {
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
  writeFileSync(join(stateDir, "cadre.asset-studio.json"), JSON.stringify({ provider: "deterministic" }));

  daemon = await startDaemon({
    stateDir,
    fake: { keepOpen: !ended },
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
    if (ended) await expect.poll(async () => (await ctl!.sessions()).find((session) => session.sessionId === sessionId)?.status).toBe("ended");
  }

  proxy = await interceptingProxy(daemon.url);
  const settings = {
    // Through the harness's proxy, which stands in for the desktop host that would hand a real
    // webview the loopback token (#746): this page is plain Chromium and has no host to ask.
    daemonUrl: proxy.url,
    userId: "asset-ui-user",
    name: "Asset UI User",
    themeId: "quiet-editorial",
    themeMode: "dark",
    servers: [],
    pinnedWorkspaces: [],
    ...(installedPlugins === undefined ? {} : { installedPlugins, gitPanelDefaultVersion: 1, corePluginDefaultVersion: 1 }),
  };
  await page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key as string, value as string),
    ["cadre.settings", JSON.stringify(settings)] as const,
  );
  await page.goto(`${dist.origin}/index.html`);

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats).toBeVisible({ timeout: 30_000 });
  if (!projectOnly) await chats.getByRole("button", { name: `open session ${SESSION_NAME},`, exact: false }).click();
}

/**
 * Wait for a save to land, answering the host's write confirmation as a person would.
 *
 * A save puts bytes on the machine, and since #1082 that is a D4 action: the host draws its own
 * "wants to act" dialog and the write waits for an answer. This spec clicked Save and waited for
 * "Source saved" with nobody at the dialog, so every save parked at "Working…" until the gate's own
 * deadline. One save stages more than once, and a frame with no chat cannot be granted "for this
 * chat", so this answers every question that appears rather than a fixed number of them -- and fails
 * if none does, because a save that never asked is the regression the gate exists to catch.
 */
async function expectSavedThroughWriteConfirmation(page: Page, footer: Locator, expected = "Source saved"): Promise<void> {
  /*
    Only an *open* question, and only one carrying the write template. A dialog that was just
    answered stays mounted for its exit animation with its sentence already cleared -- matching it
    would wait on text that is never coming back. Filtering on the sentence is also the assertion: a
    write asked about in any other words is never clicked, and the deadline below reports it.
  */
  const ask = page.locator('[role="dialog"][data-open]').filter({ hasText: "wants to act" });
  const writeAsk = ask.filter({ hasText: "Write files on" });
  let answered = 0;
  const deadline = Date.now() + 60_000;
  while (!((await footer.textContent()) ?? "").includes(expected)) {
    if (Date.now() > deadline) {
      const other = await ask.isVisible() ? ` -- an open confirmation reads "${await ask.textContent()}"` : "";
      throw new Error(`"${expected}" never appeared after ${answered} write confirmation(s); the footer reads "${await footer.textContent()}"${other}`);
    }
    if (await writeAsk.isVisible()) {
      // A dialog that closed between the check and the click is one somebody already answered.
      await writeAsk.getByRole("button", { name: "Allow once", exact: true }).click({ timeout: 2_000 }).then(() => { answered += 1; }, () => {});
    }
    await page.waitForTimeout(100);
  }
  expect(answered, "the save never raised the host's write confirmation").toBeGreaterThan(0);
}

for (const install of ["fresh", "upgraded"] as const) test(`${install} install enables the full core set and preserves Disable when reopened`, async ({ page }) => {
  await boot(page, false, false, install === "fresh" ? undefined : ["cadre.asset-studio", "cadre.git-panel", "cadre.core", "cadre.claude"]);
  await page.getByRole("button", { name: "Plugin Store", exact: true }).click();
  const store = page.getByRole("dialog", { name: "Plugin Store" });
  await expect(store.getByRole("button", { name: "Disable Core", exact: true })).toBeVisible();
  await expect(store.getByRole("button", { name: "Uninstall Core", exact: true })).toHaveCount(0);
  for (const name of ["Git", "GitHub", "Claude", "Codex", "Gemini"]) {
    await expect(store.getByRole("button", { name: `Disable ${name}`, exact: true })).toBeVisible();
    await expect(store.getByRole("button", { name: `Uninstall ${name}`, exact: true })).toHaveCount(0);
  }
  await store.getByRole("button", { name: "Disable Core", exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: `screenshots/plugin-store-core-default-${install}.png` });
  await store.getByRole("button", { name: "Disable Codex", exact: true }).click();
  await expect(store.getByRole("button", { name: "Enable Codex", exact: true })).toBeVisible();
  await store.getByRole("button", { name: "Disable Core", exact: true }).click();
  await expect(store.getByRole("button", { name: "Enable Core", exact: true })).toBeVisible();
  const reopened = await page.context().newPage();
  await reopened.goto(`${dist.origin}/index.html`);
  await reopened.getByRole("button", { name: "Plugin Store", exact: true }).click();
  await expect(reopened.getByRole("dialog", { name: "Plugin Store" }).getByRole("button", { name: "Enable Core", exact: true })).toBeVisible();
  await expect(reopened.getByRole("dialog", { name: "Plugin Store" }).getByRole("button", { name: "Enable Codex", exact: true })).toBeVisible();
});

for (const mode of ["session", "project without chats", "ended chat"]) test(`${mode}: edits and generates 2D resources through the real supervised service`, async ({ page }) => {
  await boot(page, mode === "project without chats", mode === "ended chat");
  await page.getByRole("button", { name: "Plugin Store" }).click();
  const store = page.getByRole("dialog", { name: "Plugin Store" });
  await store.getByRole("button", { name: "Enable 2D Asset Studio" }).click();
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
  await expectSavedThroughWriteConfirmation(page, studio.locator(".studio2d-footer"));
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
  await expectSavedThroughWriteConfirmation(page, studio.locator(".studio2d-footer"));
  expect(existsSync(join(scratch[0]!, "potion.png"))).toBe(true);
  expect(existsSync(join(scratch[0]!, ".cadre", "asset-studio", "projects", ".migrated-from-dsh"))).toBe(true);
  expect(existsSync(join(scratch[0]!, ".dsh"))).toBe(false);
  await page.getByRole("button", { name: "Plugin Store" }).click();
  await store.getByRole("button", { name: "Disable 2D Asset Studio" }).click();
  await expect(store.getByRole("button", { name: "Enable 2D Asset Studio" })).toBeVisible();
  await expect(frame).toHaveCount(0);
  expect(existsSync(join(scratch[0]!, ".cadre", "asset-studio", "documents"))).toBe(true);
});

test('SVG editing copies and multi-frame GIF edits round-trip through the real daemon', async ({ page }) => {
  await boot(page, true);
  const { createRequire } = await import('node:module');
  const sharp = createRequire(new URL('../../../plugins/asset-studio/package.json', import.meta.url))('sharp');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><rect width="32" height="24" fill="#997733"/></svg>';
  writeFileSync(join(scratch[0]!, 'icon.svg'), svg);
  const bmp = Buffer.alloc(54 + 8 * 8 * 3); bmp.write('BM'); bmp.writeUInt32LE(bmp.length, 2); bmp.writeUInt32LE(54, 10); bmp.writeUInt32LE(40, 14); bmp.writeInt32LE(8, 18); bmp.writeInt32LE(8, 22); bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28); for (let i = 54; i < bmp.length; i += 3) { bmp[i] = 30; bmp[i + 1] = 120; bmp[i + 2] = 220; }
  writeFileSync(join(scratch[0]!, 'tile.bmp'), bmp);
  const raw = Buffer.alloc(8 * 8 * 4 * 2); for (let i = 0; i < 128; i++) { raw[i * 4 + (i < 64 ? 0 : 1)] = 255; raw[i * 4 + 3] = 255; }
  writeFileSync(join(scratch[0]!, 'walk.gif'), await sharp(raw, { raw: { width: 8, height: 16, channels: 4, pageHeight: 8 } }).gif({ delay: [10, 240], loop: 2 }).toBuffer());
  await page.getByRole('button', {name:'Plugin Store',exact:true}).click();
  const store = page.getByRole('dialog', {name:'Plugin Store'});
  await store.getByRole('button', {name:'Enable 2D Asset Studio',exact:true}).click();
  await store.getByRole('button', {name:'Open 2D Asset Studio',exact:true}).click();
  const view = page.locator('[data-cadre-plugin-pane] iframe').contentFrame();
  await expect(view.getByTestId('asset-studio')).toBeVisible({timeout:30000});
  await expect(view.locator('.studio2d-footer')).toContainText('Source loaded');
  await view.getByLabel('Resource format').selectOption('svg');
  await expect(view.getByRole('option', {name:/icon.svg/})).toBeVisible({timeout:30000});
  await view.getByRole('option', {name:/icon.svg/}).click();
  await expect(view.locator('.studio2d-savebar')).toContainText('icon.svg', {timeout:10000});
  await expect(view.getByAltText('icon.svg')).toBeVisible();
  await view.getByRole('button', {name:'Create editing copy…'}).click();
  const dialog = view.getByTestId('cadre-frame-dialog');
  await dialog.getByRole('textbox').fill('64 × 48'); await dialog.getByRole('button',{name:'OK',exact:true}).click();
  await expect(view.getByLabel('Pixel canvas',{exact:true})).toBeVisible();
  await view.getByRole('button',{name:'Save',exact:true}).click();
  await dialog.getByRole('textbox').fill('icon-edited.png');
  await dialog.getByRole('button',{name:'OK',exact:true}).click();
  await expectSavedThroughWriteConfirmation(page, view.locator('.studio2d-footer'));
  expect(readFileSync(join(scratch[0]!, 'icon.svg'), 'utf8')).toBe(svg);
  expect((await sharp(readFileSync(join(scratch[0]!, 'icon-edited.png'))).metadata()).width).toBe(64);
  await view.getByLabel('Resource format').selectOption('all');
  await view.getByRole('option', {name:/tile.bmp/}).click();
  await expect(view.getByAltText('tile.bmp')).toBeVisible();
  await view.getByRole('button', {name:'Create editing copy…'}).click();
  await dialog.getByRole('button',{name:'OK',exact:true}).click();
  await expect(view.getByLabel('Pixel canvas',{exact:true})).toBeVisible();
  await view.getByRole('button',{name:'Save',exact:true}).click(); await dialog.getByRole('textbox').fill('tile-edited.png'); await dialog.getByRole('button',{name:'OK',exact:true}).click();
  await expectSavedThroughWriteConfirmation(page, view.locator('.studio2d-footer'));
  expect(readFileSync(join(scratch[0]!, 'tile.bmp'))).toEqual(bmp);
  const tile = await sharp(readFileSync(join(scratch[0]!, 'tile-edited.png'))).raw().toBuffer(); expect([...tile.subarray(0, 4)]).toEqual([220, 120, 30, 255]);
  await view.getByRole('option', {name:/walk.gif/}).click();
  await expect(view.locator('.px-frame')).toHaveCount(2);
  await expect(view.getByLabel('Frame duration',{exact:true})).toHaveValue('10');
  await view.getByLabel('Frame duration',{exact:true}).focus(); await view.locator('.studio2d-savebar').click();
  await expect(view.getByLabel('Frame duration',{exact:true})).toHaveValue('10');
  await view.getByRole('button', {name:'Play animation',exact:true}).click();
  await expect(view.getByRole('button', {name:'Pause animation',exact:true})).toBeVisible();
  await expect(view.getByRole('button', {name:'Play animation',exact:true})).toBeVisible({timeout:5000});
  await view.getByLabel('Brush color',{exact:true}).fill('#ffffff'); await drawPixel(view.getByLabel('Pixel canvas',{exact:true}),0,0);
  await view.getByRole('button',{name:'Save',exact:true}).click();
  await expectSavedThroughWriteConfirmation(page, view.locator('.studio2d-footer'));
  const info = await sharp(readFileSync(join(scratch[0]!, 'walk.gif')), {animated:true}).metadata();
  expect(info.pages).toBe(2); expect(info.delay).toEqual([10,240]); expect(info.loop).toBe(2);
  await page.screenshot({path:join(import.meta.dirname,'../screenshots/2d-formats-real-daemon.png')});
});

import { test, expect, type BrowserContext } from "@playwright/test";
import { createServer, type Server, type RequestListener } from "node:http";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const sources = ["game_export/tests.rs", "game_export/fixtures/save-game.html", "game_export/native.rs", "game_export/capture.rs", "game_export/slim.rs", "game_export/phone.rs", "game_export/phone-runtime.js", "game_export/touch.rs", "touch_controls/mod.rs", "touch_controls/runtime.js"];
type Manifest = {
  sources: Record<string, string>;
  artifacts: Record<string, { files: Record<string, string>; sha256: string }>;
};
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No isolated export listener");
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
async function cleanup(context: BrowserContext | undefined, servers: Server[], profile: string) {
  try {
    const results = await Promise.allSettled([context?.close(), ...servers.map(close)]);
    const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Save proof cleanup failed");
  } finally { rmSync(profile, { recursive: true, force: true }); }
}

for (const mode of ["static", "slim"]) {
  test(`${mode} owner-reviewed export preserves authored saves across a browser process restart`, async ({ playwright, browserName }, testInfo) => {
    const manifestDir = fileURLToPath(new URL("../../../crates/cadred", import.meta.url));
    const directory = process.env.CADRE_AUTHORED_SAVES_ARTIFACT;
    if (!directory) throw new Error("Set CADRE_AUTHORED_SAVES_ARTIFACT to the unique path printed by the native producer.");
    const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as Manifest;
    expect(Object.keys(manifest.sources).sort()).toEqual([...sources].sort());
    for (const source of sources) expect(sha(readFileSync(join(manifestDir, "src", source)))).toBe(manifest.sources[source]);
    const artifact = manifest.artifacts[mode];
    expect(sha(readFileSync(join(directory, `${mode}.zip`)))).toBe(artifact.sha256);
    const files = new Map<string, Buffer>();
    for (const [name, digest] of Object.entries(artifact.files)) {
      const bytes = readFileSync(join(directory, mode, name));
      expect(sha(bytes)).toBe(digest);
      files.set(`/${name}`, bytes);
    }
    const handler: RequestListener = (request, response) => {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      const bytes = files.get(path);
      if (!bytes) { response.writeHead(404); response.end(); return; }
      response.writeHead(200, {
        "Content-Type": path.endsWith(".js") ? "text/javascript; charset=utf-8" : path.endsWith(".html") ? "text/html; charset=utf-8" : "application/json",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      });
      response.end(bytes);
    };
    const server = createServer(handler), other = createServer(handler);
    const profile = mkdtempSync(join(tmpdir(), "cadre-authored-save-profile-"));
    let context: BrowserContext | undefined;
    try {
      const origin = await listen(server), otherOrigin = await listen(other);
      const launch = () => playwright[browserName].launchPersistentContext(profile, {
        headless: true, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
      });
      context = await launch();
      let page = await context.newPage();
      await page.goto(`${origin}/index.html`);
      await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeHidden();
      await page.getByRole("button", { name: "New Game", exact: true }).tap();
      await page.getByRole("button", { name: "Reach next clearing", exact: true }).tap();
      await page.getByRole("button", { name: "Reach next clearing", exact: true }).tap();
      await expect(page.locator("#status")).toHaveText("Checkpoint saved.");
      await expect(page.locator("output")).toHaveText("Clearing 2");
      await page.evaluate(() => localStorage.setItem("another-game.progress.v1", "unrelated"));
      // Close the complete persistent browser context/process, with no
      // storageState export/import or script that restores the game's data.
      await context.close(); context = undefined;
      context = await launch();
      page = await context.newPage();
      await page.goto(`${origin}/index.html`);
      await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Continue", exact: true }).tap();
      await expect(page.locator("output")).toHaveText("Clearing 2");
      await page.screenshot({ path: testInfo.outputPath(`${mode}-resumed.png`) });
      await page.goto(`${otherOrigin}/index.html`);
      await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeHidden();
      await expect.poll(() => page.evaluate(() => localStorage.getItem("meadow.progress.v1"))).toBeNull();
      await page.goto(`${origin}/index.html`);
      await page.getByRole("button", { name: "New Game", exact: true }).tap();
      await expect.poll(() => page.evaluate(() => localStorage.getItem("meadow.progress.v1"))).toBeNull();
      expect(await page.evaluate(() => localStorage.getItem("another-game.progress.v1"))).toBe("unrelated");
      await context.close(); context = undefined;
      context = await launch();
      page = await context.newPage();
      await page.goto(`${origin}/index.html`);
      await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeHidden();
      expect(await page.evaluate(() => localStorage.getItem("another-game.progress.v1"))).toBe("unrelated");
    } finally {
      await cleanup(context, [server, other], profile);
    }
  });
}

/**
 * Does the real application entry actually boot?
 *
 * Every other gate in this repo loads `scenarios.html`, which mounts components through
 * `src/scenarios/registry.tsx` and never evaluates `src/main.tsx`. So the application's own entry —
 * theme bootstrap, the workbench initialisation, the boot connect, the local-daemon provider, and
 * the `createRoot(...).render(...)` that depends on all of them having not thrown — had no
 * end-to-end coverage at all. A blank window is exactly the failure that hides there: every unit
 * test, screenshot and scenario stays green because none of them load the page the user opens.
 *
 * This runs against the **built** output rather than the dev server, because the production bundle
 * is what ships and has already been observed to differ (the TextMate worker behaves differently
 * under it).
 */
import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

const DIST = resolve(fileURLToPath(new URL("../dist", import.meta.url)));

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

let server: Server;
let origin: string;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const url = (req.url ?? "/").split("?")[0]!;
    const rel = url === "/" ? "index.html" : decodeURIComponent(url).replace(/^\//, "");
    const file = normalize(join(DIST, rel));
    // Refuse anything that escapes the build directory.
    if (!file.startsWith(DIST) || !existsSync(file)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});

test("the application entry renders rather than leaving a blank page", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await page.goto(`${origin}/index.html`);
  // The shell is the first thing the user sees; if main.tsx threw, #root stays empty forever.
  await expect(page.locator("#root")).not.toBeEmpty({ timeout: 15_000 });

  const rendered = await page.evaluate(() => document.getElementById("root")?.innerHTML.length ?? 0);
  expect(rendered, "#root should contain a real tree, not a stub").toBeGreaterThan(1_000);

  // A module-level throw in the entry aborts evaluation before render, so surface it plainly rather
  // than as an unexplained empty root.
  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});

test("the shell's own chrome is present, not just some DOM", async ({ page }) => {
  await page.goto(`${origin}/index.html`);
  await expect(page.locator("#root")).not.toBeEmpty({ timeout: 15_000 });

  // Something recognisably CADRE, so a rendered error page cannot pass as success.
  await expect(page.getByText("CADRE").first()).toBeVisible();
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import {
  PLUGIN_FRAME_DOCUMENT_MESSAGE,
  PLUGIN_FRAME_HEIGHT_MESSAGE,
  PLUGIN_FRAME_LOADED_MESSAGE,
} from "../src/plugins/frameLoader.js";

const CLIENT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const LOADER_HTML = readFileSync(resolve(CLIENT_ROOT, "dist-plugin/plugin-frame-loader.html"), "utf8");
const HOST_URL = "http://cadre-section-height.test/host.html";

async function mountAutoHeightFrame(page: Page, documentHtml: string, initialHeight = 150) {
  await page.route("**/host.html", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/html" },
      body: `<!DOCTYPE html><html><body style="margin:0"><div id="box" style="width:320px;height:${initialHeight}px"></div></body></html>`,
    }),
  );
  await page.goto(HOST_URL);
  await page.evaluate(
    ({ loaderHtml, html, docMsg, loadedMsg, heightMsg }) => {
      const box = document.getElementById("box")!;
      const iframe = document.createElement("iframe");
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.style.width = "100%";
      iframe.style.height = "100%";
      iframe.style.border = "0";
      const heights: number[] = [];
      (window as unknown as { __heights: number[]; __loaded: boolean }).__heights = heights;
      (window as unknown as { __loaded: boolean }).__loaded = false;
      window.addEventListener("message", (event) => {
        if (event.source !== iframe.contentWindow) return;
        const data = event.data as { type?: string; height?: number } | null;
        if (data?.type === loadedMsg) {
          (window as unknown as { __loaded: boolean }).__loaded = true;
        }
        if (data !== null && data.type === heightMsg && typeof data.height === "number") {
          const clamped = Math.min(600, Math.max(64, Math.ceil(data.height)));
          heights.push(clamped);
          box.style.height = `${clamped}px`;
        }
      });
      iframe.addEventListener("load", () => {
        iframe.contentWindow?.postMessage({ type: docMsg, html, autoHeight: true }, "*");
      }, { once: true });
      iframe.srcdoc = loaderHtml;
      box.appendChild(iframe);
    },
    {
      loaderHtml: LOADER_HTML,
      html: documentHtml,
      docMsg: PLUGIN_FRAME_DOCUMENT_MESSAGE,
      loadedMsg: PLUGIN_FRAME_LOADED_MESSAGE,
      heightMsg: PLUGIN_FRAME_HEIGHT_MESSAGE,
    },
  );
  await expect.poll(() => page.evaluate(() => (window as unknown as { __loaded: boolean }).__loaded)).toBe(true);
}

test("HTML panelSection auto-sizes past 150px for taller content (#1103)", async ({ page }) => {
  await mountAutoHeightFrame(
    page,
    '<!DOCTYPE html><html><body style="margin:0"><div style="height:260px">tall</div><script type="module">1</script></body></html>',
  );
  await expect.poll(() => page.evaluate(() => document.getElementById("box")!.getBoundingClientRect().height)).toBe(260);
});

test("HTML panelSection catches nested overflow outside a shorter direct child (#1103 review)", async ({ page }) => {
  await mountAutoHeightFrame(
    page,
    '<!DOCTYPE html><html><body style="margin:0"><div style="height:80px;overflow:visible"><div style="height:310px">overflow</div></div><script type="module">1</script></body></html>',
  );
  await expect.poll(() => page.evaluate(() => document.getElementById("box")!.getBoundingClientRect().height)).toBeGreaterThanOrEqual(310);
});

test("HTML panelSection does not walk up to 600px on 100vh + default body margins (#1103 review)", async ({ page }) => {
  await mountAutoHeightFrame(
    page,
    '<!DOCTYPE html><html><body><main style="min-height:100vh">short</main><script type="module">1</script></body></html>',
    180,
  );
  await expect.poll(() => page.evaluate(() => (window as unknown as { __heights: number[] }).__heights.length)).toBeGreaterThanOrEqual(1);
  // Give ResizeObserver several animation frames to confirm it does not keep climbing.
  await page.waitForTimeout(200);
  const finalHeight = await page.evaluate(() => document.getElementById("box")!.getBoundingClientRect().height);
  expect(finalHeight).toBeLessThan(260);
});

test("HTML panelSection tracks late child growth inside a height:100% body (#1103 review)", async ({ page }) => {
  await mountAutoHeightFrame(
    page,
    '<!DOCTYPE html><html style="height:100%"><body style="margin:0;height:100%"><section id="s" style="height:100px">grow</section><script type="module">setTimeout(() => { document.getElementById("s").style.height = "290px"; }, 80);</script></body></html>',
    180,
  );
  await expect.poll(() => page.evaluate(() => document.getElementById("box")!.getBoundingClientRect().height)).toBe(290);
});

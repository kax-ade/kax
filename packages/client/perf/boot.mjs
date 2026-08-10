/**
 * Cold boot of the **built** app over local HTTP: how long until `#root` has content, and how much
 * JavaScript the browser had to fetch to get there.
 *
 *   node perf/boot.mjs [--label BEFORE]
 *
 * Both an unthrottled and a 4x-CPU-throttled run, because the whole point of deferring the
 * workbench is the slow machine: on a fast one the parse is cheap enough to hide.
 *
 * The "before" cut is made **in the page**, off Resource Timing, so the script bytes and the
 * `#root` fill share one clock. Correlating Playwright's `response` events with an in-page
 * `performance.now()` would not: they are different clocks and the event fires after the fact.
 */
import { chromium } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { serveDist } from "./server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(here, "..", "dist");
const label = process.argv.includes("--label") ? process.argv[process.argv.indexOf("--label") + 1] : "run";

const COLLECT = () => {
  // The default buffer is 250 entries and the app fetches ~90; raised anyway, because a silently
  // truncated buffer would read as "the app got smaller".
  performance.setResourceTimingBufferSize(2000);
  window.__bootRootFilled = new Promise((resolve) => {
    const done = () => {
      const el = document.getElementById("root");
      if (!el || el.childElementCount === 0) return false;
      resolve(performance.now());
      return true;
    };
    const start = () => {
      if (done()) return;
      const mutations = new MutationObserver(() => {
        if (done()) mutations.disconnect();
      });
      mutations.observe(document.documentElement, { childList: true, subtree: true });
    };
    if (document.documentElement) start();
    else document.addEventListener("readystatechange", start, { once: true });
  });
};

async function once(origin, throttleRate) {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(COLLECT);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  if (throttleRate > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttleRate });

  await page.goto(`${origin}/index.html`, { waitUntil: "commit" });
  const result = await page.evaluate(async () => {
    const rootFilledMs = await window.__bootRootFilled;
    // Read after the fact, not from a PerformanceObserver: the observer's callback is batched, so
    // an entry that completed before the fill can arrive after it and be missed.
    const scripts = performance.getEntriesByType("resource").filter((entry) => /\.m?js(\?|$)/.test(entry.name));
    const before = scripts.filter((entry) => entry.responseEnd > 0 && entry.responseEnd <= rootFilledMs);
    const bytes = (list) => list.reduce((sum, entry) => sum + (entry.encodedBodySize || entry.transferSize || 0), 0);
    return { rootFilledMs, jsFiles: before.length, jsBytes: bytes(before) };
  });
  // Deferring the workbench *moves* bytes rather than removing them; the eventual total is what
  // shows that, so it is read once the page has stopped fetching.
  await page.waitForLoadState("networkidle").catch(() => {});
  const total = await page.evaluate(() => {
    const scripts = performance.getEntriesByType("resource").filter((entry) => /\.m?js(\?|$)/.test(entry.name));
    return {
      jsFilesTotal: scripts.length,
      jsBytesTotal: scripts.reduce((sum, entry) => sum + (entry.encodedBodySize || entry.transferSize || 0), 0),
    };
  });
  await browser.close();
  return { ...result, ...total, jsMiB: result.jsBytes / (1024 * 1024) };
}

const server = await serveDist(DIST);
try {
  const rows = [];
  for (const rate of [1, 4]) {
    // Best of three: a cold browser profile pays for its own first-run work, which is not the app's.
    const runs = [];
    for (let i = 0; i < 3; i++) runs.push(await once(server.origin, rate));
    const best = runs.reduce((a, b) => (a.rootFilledMs <= b.rootFilledMs ? a : b));
    rows.push({ rate, ...best, all: runs.map((r) => Math.round(r.rootFilledMs)) });
  }
  console.log(`\n== boot [${label}] ==`);
  console.log("cpu    #root filled (ms)   JS files before   JS MiB before   all runs");
  for (const r of rows) {
    console.log(
      `${(r.rate + "x").padStart(3)}  ${r.rootFilledMs.toFixed(0).padStart(17)}  ${String(r.jsFiles).padStart(17)}  `
      + `${r.jsMiB.toFixed(2).padStart(13)}   ${r.all.join(", ")}`,
    );
  }
  console.log(
    `(page total: ${rows[0].jsFilesTotal} JS files, `
    + `${(rows[0].jsBytesTotal / (1024 * 1024)).toFixed(2)} MiB)`,
  );
  console.log(JSON.stringify({ label, rows }));
} finally {
  await server.close();
}

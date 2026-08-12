/**
 * Throwaway behavioural check for the windowing rework: does a reader who scrolls up still get more
 * of the conversation, and do they keep their place when it arrives?
 *
 * Not a test - `Transcript.test.tsx` cannot drive this, because assistant-ui's external store does
 * not republish a re-rendered `events` prop under Testing Library. Run by hand:
 *   node perf/scroll-check.mjs --dist .perf-after
 */
import { chromium } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { serveDist } from "./server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf("--dist");
const DIST = resolve(here, "..", i > -1 ? process.argv[i + 1] : "dist");

const server = await serveDist(DIST);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.setDefaultTimeout(0);
await page.goto(`${server.origin}/scenarios.html?scenario=session-transcript`);
await page.waitForSelector("html[data-scenario-ready=true]");
await page.waitForSelector("[aria-label=transcript]");

await page.evaluate(() => {
  const yieldTask = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); });
  const viewport = () => document.querySelector("[aria-label=transcript]");
  window.__settle = (root) => new Promise((done) => {
    let dirty = false;
    const obs = new MutationObserver(() => { dirty = true; });
    obs.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
    const tick = async () => {
      await yieldTask();
      if (dirty) { dirty = false; void tick(); return; }
      obs.disconnect();
      done();
    };
    void tick();
  });
  let seq = 1000;
  window.__emit = (n) => {
    for (let k = 0; k < n; k += 1) {
      const s = seq++;
      window.__cadreScenario.emit({
        type: "session.event",
        sessionId: "session-claude",
        seq: s,
        ts: new Date(1_760_000_000_000 + s * 1000).toISOString(),
        event: { kind: "assistant_text", data: { text: `step ${s}` } },
      });
    }
    return window.__settle(viewport());
  };
  window.__state = () => {
    const v = viewport();
    return {
      holdingBack: document.querySelector("[data-transcript-window]")?.getAttribute("data-holding-back") ?? null,
      scrollTop: Math.round(v.scrollTop),
      scrollHeight: Math.round(v.scrollHeight),
      fromBottom: Math.round(v.scrollHeight - v.scrollTop - v.clientHeight),
      bubbles: v.querySelectorAll("[data-turn]").length,
      firstText: v.querySelector("[data-turn=assistant]")?.textContent?.slice(0, 20) ?? "",
    };
  };
  window.__scrollTo = (top) => {
    const v = viewport();
    v.scrollTop = top;
    return window.__settle(v);
  };
});

const say = async (label) => console.log(label.padEnd(34), JSON.stringify(await page.evaluate(() => window.__state())));

for (let n = 0; n < 30; n += 1) await page.evaluate(() => window.__emit(100));
await say("3000 events, pinned to bottom");

// Scroll into the lookahead zone: the window should extend, and the reader's distance from the
// bottom of the *old* content must survive the step arriving above them.
for (let step = 1; step <= 3; step += 1) {
  const before = await page.evaluate(() => window.__state());
  await page.evaluate(() => window.__scrollTo(300));
  await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
  const after = await page.evaluate(() => window.__state());
  console.log(
    `extend #${step}: holdingBack ${before.holdingBack} -> ${after.holdingBack}, `
    + `scrollTop 300 -> ${after.scrollTop}, gained ${after.scrollHeight - before.scrollHeight}px, `
    + `bubbles ${before.bubbles} -> ${after.bubbles}, kept place: ${after.scrollTop - 300 === after.scrollHeight - before.scrollHeight}`,
  );
}

// Output arriving below a reader who has scrolled up must not move them.
const parked = await page.evaluate(() => window.__state());
await page.evaluate(() => window.__emit(50));
await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
const afterAppend = await page.evaluate(() => window.__state());
console.log(`append below a scrolled-up reader: scrollTop ${parked.scrollTop} -> ${afterAppend.scrollTop}, `
  + `holdingBack ${parked.holdingBack} -> ${afterAppend.holdingBack}`);

// Back to the bottom: the tail-follow must re-engage and the window must slide again.
await page.evaluate(() => window.__scrollTo(1e9));
await page.evaluate(() => window.__emit(200));
await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
await say("scrolled back to the bottom");

await browser.close();
await server.close();

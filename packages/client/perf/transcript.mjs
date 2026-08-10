/**
 * Transcript throughput against the **production build**, driven through the real
 * `engine.onEvent` path (`window.__cadreScenario.emit` -> mock transport -> engine -> controller ->
 * store -> React).
 *
 *   node perf/transcript.mjs [--sizes 500,2000,5000]
 *
 * Per event we measure "emit -> DOM stable": the wall clock from handing the frame to the transport
 * until a full macrotask passes with no mutation under the transcript viewport. MessageChannel is
 * the yield (setTimeout clamps to 1-4 ms, which would swamp a 2 ms signal) and a MutationObserver
 * is the commit detector (React 18 can spread one update over several macrotasks, so a fixed number
 * of yields under-measures the large trees this exists to size).
 */
import { chromium } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { serveDist } from "./server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(here, "..", "dist");

const sizesArg = process.argv.indexOf("--sizes");
const SIZES = sizesArg > -1 ? process.argv[sizesArg + 1].split(",").map(Number) : [500, 2000, 5000];
const label = process.argv.includes("--label") ? process.argv[process.argv.indexOf("--label") + 1] : "run";
// Best of N whole passes, in fresh pages. This machine is noisy enough that one pass at 500 events
// has been seen at both 2.9 and 6.9 ms/event on an unchanged build, which is larger than some of
// the effects being measured; the minimum is the run least disturbed by everything else running.
const REPEAT = process.argv.includes("--repeat") ? Number(process.argv[process.argv.indexOf("--repeat") + 1]) : 1;
// One human turn every N events. It decides how many *messages* the transcript has, because
// `chunkExternalMessages` folds a whole agent turn into one, so it decides how much the message
// window can do: at 5 the transcript is chatty and windowing bites, at 50 it is a handful of very
// large messages and the remaining cost is per-part, which windowing by message cannot reach.
const TURN_EVERY = process.argv.includes("--turn-every") ? Number(process.argv[process.argv.indexOf("--turn-every") + 1]) : 5;

function quantile(sorted, q) {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

async function pass(origin) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const results = [];
  try {
    await page.goto(`${origin}/scenarios.html?scenario=session-transcript`);
    await page.waitForSelector("html[data-scenario-ready=true]");
    await page.waitForSelector("[aria-label=transcript]");

    await page.evaluate((turnEvery) => {
      const yieldTask = () =>
        new Promise((r) => {
          const ch = new MessageChannel();
          ch.port1.onmessage = () => r();
          ch.port2.postMessage(0);
        });

      /** Resolve once a whole macrotask has passed with no mutation under `root`. */
      function settled(root) {
        return new Promise((resolve) => {
          let dirty = false;
          const obs = new MutationObserver(() => {
            dirty = true;
          });
          obs.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
          const tick = async () => {
            await yieldTask();
            if (dirty) {
              dirty = false;
              void tick();
              return;
            }
            obs.disconnect();
            resolve();
          };
          void tick();
        });
      }

      // A realistic mix rather than one kind: `joinExternalMessages` folds a contiguous run of
      // assistant output into a single message, so a stream of pure `assistant_text` would build
      // one enormous message and measure nothing about per-message cost.
      function makeEvent(sessionId, seq) {
        if (seq % turnEvery === 0) {
          return { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: `turn ${seq}` } };
        }
        // The agent kinds keep their own 5-cycle so that `tool_result` still lands directly after
        // the `tool_call` it pairs with; at the default `turnEvery` of 5, phase 0 is the human turn
        // above and this is exactly the mix the reported numbers were taken with.
        const phase = seq % 5;
        if (phase === 1) {
          return { kind: "assistant_text", data: { text: `Working on step ${seq} of the plan.` } };
        }
        if (phase === 2) {
          return {
            kind: "tool_call",
            data: { toolCallId: `perf-${seq}`, name: "Read", input: { file_path: `src/file-${seq}.ts` } },
          };
        }
        if (phase === 3) {
          return { kind: "tool_result", data: { toolCallId: `perf-${seq - 1}`, output: `contents of file ${seq}` } };
        }
        return { kind: "status", data: { phase: `checkpoint ${seq}` } };
      }

      window.__perf = {
        async feed(n) {
          const viewport = document.querySelector("[aria-label=transcript]");
          const emit = window.__cadreScenario.emit;
          const sessionId = window.__perfSessionId;
          const times = [];
          for (let i = 0; i < n; i++) {
            const seq = window.__perfSeq++;
            const event = {
              type: "session.event",
              sessionId,
              seq,
              ts: new Date(1_760_000_000_000 + seq * 1000).toISOString(),
              event: makeEvent(sessionId, seq),
            };
            const t0 = performance.now();
            emit(event);
            await settled(viewport);
            times.push(performance.now() - t0);
          }
          return times;
        },
        domNodes() {
          return document.querySelector("[aria-label=transcript]").querySelectorAll("*").length;
        },
        storeBytes() {
          return window.__perfStoreBytes ? window.__perfStoreBytes() : -1;
        },
      };
    }, TURN_EVERY);

    // The session the panel is showing (`seedActiveTranscript`). The transport routes on
    // `sessionId`, and a wrong one is silently accepted and rendered nowhere.
    await page.evaluate(() => {
      window.__perfSessionId = "session-claude";
      window.__perfSeq = 1000;
    });

    let fed = 0;
    for (const size of SIZES) {
      const times = await page.evaluate((n) => window.__perf.feed(n), size - fed);
      fed = size;
      const sorted = [...times].sort((a, b) => a - b);
      const nodes = await page.evaluate(() => window.__perf.domNodes());
      const heap = await heapBytes(page);
      results.push({
        size,
        median: quantile(sorted, 0.5),
        p95: quantile(sorted, 0.95),
        mean: times.reduce((a, b) => a + b, 0) / times.length,
        nodes,
        heapMiB: heap / (1024 * 1024),
      });
    }
  } finally {
    await browser.close();
  }
  return results;
}

async function main() {
  const server = await serveDist(DIST);
  let best;
  try {
    for (let i = 0; i < REPEAT; i += 1) {
      const run = await pass(server.origin);
      best = best ? best.map((row, idx) => (row.median <= run[idx].median ? row : run[idx])) : run;
    }
  } finally {
    await server.close();
  }

  console.log(`\n== transcript [${label}] (best of ${REPEAT}) ==`);
  console.log("events  ms/event(med)  ms/event(p95)  ms/event(mean)  DOM nodes   heap MiB");
  for (const r of best) {
    console.log(
      `${String(r.size).padStart(6)}  ${r.median.toFixed(2).padStart(12)}  ${r.p95.toFixed(2).padStart(13)}  `
      + `${r.mean.toFixed(2).padStart(14)}  ${String(r.nodes).padStart(9)}  ${r.heapMiB.toFixed(2).padStart(9)}`,
    );
  }
  console.log(JSON.stringify({ label, results: best }));
}

/**
 * Live heap after a forced collection. `performance.memory.usedJSHeapSize` is bucketed by Chrome
 * for cross-origin privacy and reported the identical figure for 500 and 5,000 events; the
 * protocol's own number is not.
 */
async function heapBytes(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("HeapProfiler.enable");
  await cdp.send("HeapProfiler.collectGarbage");
  const usage = await cdp.send("Runtime.getHeapUsage");
  await cdp.detach();
  return usage.usedSize ?? 0;
}

await main();

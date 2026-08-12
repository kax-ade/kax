/**
 * The measurements the transcript windowing work is judged on, against the **production build**,
 * driven through the real `engine.onEvent` path
 * (`window.__cadreScenario.emit` -> mock transport -> engine -> controller -> store -> React).
 *
 *   node perf/transcript-window.mjs --dist ../dist --label after [--only dom,burst,frames,settle]
 *
 * Deliberately a static server over a built `dist` rather than a vite dev server: HMR reloading the
 * page mid-run turns every number into noise, and several agents edit this repo at once. It also
 * makes an A/B honest - build two `dist`s from trees that differ only in the change under test and
 * point `--dist` at each, rather than trusting that nothing else moved between runs.
 *
 * - **dom** - 4,000 (and 20,000) pure `assistant_text` events, which is the shape a *message* window
 *   cannot see: `joinExternalMessages` folds a contiguous assistant run into one message. Reported
 *   as nodes under the transcript viewport, plus what the window claims to be holding back.
 * - **frames** - a 90 s stream at ~120 events/s with a rAF loop running, p50 frame interval per
 *   third of the run. This is the number a reader feels. `--prefill` starts it on a long transcript.
 * - **settle** - one event's "emit -> DOM stable" cost at a given transcript length, which is the
 *   per-event term windowing is meant to flatten.
 * - **burst** - a whole conversation arriving in a single render, which is what a pane mounted
 *   before its backfill lands actually does. It catches a window decided one commit too late: the
 *   runtime is handed everything first, and the correct-looking end state hides it.
 *
 * `scroll-check.mjs` beside this is the behavioural half - does a reader who scrolls up still get
 * more, and keep their place - which no number here can answer.
 */
import { chromium } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { serveDist } from "./server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};

const DIST = resolve(here, "..", arg("dist", "dist"));
const LABEL = arg("label", "run");
const ONLY = arg("only", "dom,frames,settle").split(",");
const FRAME_SECONDS = Number(arg("frame-seconds", "90"));
const SETTLE_SIZES = arg("settle-sizes", "1000,5000,10000,20000").split(",").map(Number);
const DOM_SIZES = arg("dom-sizes", "4000,20000").split(",").map(Number);
// Events already in the transcript before the frame clock starts. The interesting question once the
// window is bounded is whether a *long* conversation still drops frames, which a stream starting
// from empty never reaches.
const PREFILL = Number(arg("prefill", "0"));
const BURST_SIZES = arg("burst-sizes", "2000,10000").split(",").map(Number);

function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Everything that runs inside the page. Installed once per page as `window.__perf`.
 *
 * `settled` is the same detector the older `transcript.mjs` uses: a full macrotask with no mutation
 * under the viewport. MessageChannel is the yield because `setTimeout` clamps to 1-4 ms, which would
 * swamp the signal, and React 18 can spread one update over several macrotasks so a fixed number of
 * yields under-measures exactly the large trees this exists to size.
 */
function installHarness() {
  const yieldTask = () =>
    new Promise((r) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => r();
      ch.port2.postMessage(0);
    });

  const viewport = () => document.querySelector("[aria-label=transcript]");

  function settled(root) {
    return new Promise((done) => {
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
        done();
      };
      void tick();
    });
  }

  let seq = 1000;
  const sessionId = "session-claude";

  /**
   * The two shapes that matter, and they measure different things.
   *
   * `assistant` is a pure agent run - no `user_message` anywhere - which is what a long autonomous
   * session looks like and what the message window cannot bound, because the whole run is one
   * message. `mixed` puts a human turn every fifth event, which is the shape the window was
   * originally measured against and the one where it does bound the mounted message count.
   */
  function makeEvent(shape, n) {
    if (shape === "assistant") {
      const phase = n % 4;
      if (phase === 0) return { kind: "assistant_text", data: { text: `Working on step ${n} of the plan.` } };
      if (phase === 1) {
        return { kind: "tool_call", data: { toolCallId: `perf-${n}`, name: "Read", input: { file_path: `src/file-${n}.ts` } } };
      }
      if (phase === 2) return { kind: "tool_result", data: { toolCallId: `perf-${n - 1}`, output: `contents of file ${n}` } };
      return { kind: "status", data: { phase: `checkpoint ${n}` } };
    }
    if (n % 5 === 0) return { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: `turn ${n}` } };
    const phase = n % 5;
    if (phase === 1) return { kind: "assistant_text", data: { text: `Working on step ${n} of the plan.` } };
    if (phase === 2) {
      return { kind: "tool_call", data: { toolCallId: `perf-${n}`, name: "Read", input: { file_path: `src/file-${n}.ts` } } };
    }
    if (phase === 3) return { kind: "tool_result", data: { toolCallId: `perf-${n - 1}`, output: `contents of file ${n}` } };
    return { kind: "status", data: { phase: `checkpoint ${n}` } };
  }

  function emitOne(shape) {
    const n = seq++;
    window.__cadreScenario.emit({
      type: "session.event",
      sessionId,
      seq: n,
      ts: new Date(1_760_000_000_000 + n * 1000).toISOString(),
      event: makeEvent(shape, n),
    });
  }

  window.__perf = {
    /** Bulk-fill without measuring, in batches, letting React catch up between them. */
    async fill(shape, count, batch = 100) {
      let left = count;
      while (left > 0) {
        const take = Math.min(batch, left);
        for (let i = 0; i < take; i += 1) emitOne(shape);
        left -= take;
        await settled(viewport());
      }
    },

    /**
     * A whole conversation arriving in one go - a pane mounted before its backfill lands, or a
     * reconnect. The window has to be right on the render that receives it: deciding it in an
     * effect is one commit late, and that commit hands the runtime every message there is.
     */
    async burst(shape, count) {
      const t0 = performance.now();
      for (let i = 0; i < count; i += 1) emitOne(shape);
      await settled(viewport());
      return performance.now() - t0;
    },

    /** Median "emit -> DOM stable" for a handful of single events at the current length. */
    async settleMs(shape, samples) {
      const times = [];
      for (let i = 0; i < samples; i += 1) {
        const t0 = performance.now();
        emitOne(shape);
        await settled(viewport());
        times.push(performance.now() - t0);
      }
      return times;
    },

    /**
     * A live stream with a frame clock running: emit on an 8 ms timer (so ~120/s when the main
     * thread keeps up, and less when it does not, exactly as a real stream degrades) and record
     * every rAF interval.
     */
    stream(shape, seconds) {
      return new Promise((done) => {
        const frames = [];
        const marks = [];
        const t0 = performance.now();
        let last = t0;
        let running = true;
        let emitted = 0;
        const tick = (t) => {
          frames.push({ at: t - t0, dt: t - last, events: emitted });
          last = t;
          if (running) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        const timer = setInterval(() => {
          emitOne(shape);
          emitted += 1;
        }, 8);
        setTimeout(() => {
          running = false;
          clearInterval(timer);
          done({ frames, marks, emitted, seconds: (performance.now() - t0) / 1000 });
        }, seconds * 1000);
      });
    },

    /** Nodes under the transcript viewport - the subtree the window is responsible for. */
    domNodes() {
      return viewport().querySelectorAll("*").length;
    },

    /** How much the window says it is holding back, or null when it holds back nothing. */
    holdingBack() {
      const marker = document.querySelector("[data-transcript-window]");
      return marker?.getAttribute("data-holding-back") ?? null;
    },

    /**
     * Mounted messages. `SpeakerName` renders exactly once per `MessagePrimitive.Root`, which makes
     * it the only exact per-message marker in the tree.
     */
    mounted() {
      return viewport().querySelectorAll("[data-turn-speaker]").length;
    },

    /** Mounted bubbles - one per `assistant_text`/`user_message` part actually rendered. */
    bubbles() {
      return viewport().querySelectorAll("[data-turn]").length;
    },
  };
}

async function freshPage(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  // A 90 s stream and a 20,000-event fill both run inside one `evaluate`; the default action
  // timeout would abort them.
  page.setDefaultTimeout(0);
  page.setDefaultNavigationTimeout(0);
  await page.goto(`${origin}/scenarios.html?scenario=session-transcript`);
  await page.waitForSelector("html[data-scenario-ready=true]");
  await page.waitForSelector("[aria-label=transcript]");
  await page.evaluate(installHarness);
  return page;
}

/** Document-wide nodes and live heap, after a forced collection, straight off the protocol. */
async function metrics(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("HeapProfiler.enable");
  await cdp.send("HeapProfiler.collectGarbage");
  await cdp.send("Performance.enable");
  const { metrics: rows } = await cdp.send("Performance.getMetrics");
  const by = Object.fromEntries(rows.map((m) => [m.name, m.value]));
  await cdp.detach();
  return { nodes: by.Nodes ?? -1, heapMiB: (by.JSHeapUsedSize ?? 0) / (1024 * 1024) };
}

async function measureDom(browser, origin) {
  const out = [];
  for (const size of DOM_SIZES) {
    const page = await freshPage(browser, origin);
    try {
      // Filled from Node in slices, so a stalled page shows up as a slow slice rather than as one
      // opaque call that either returns or does not.
      for (let done = 0; done < size; done += 1000) {
        await page.evaluate((n) => window.__perf.fill("assistant", n), Math.min(1000, size - done));
      }
      const viewportNodes = await page.evaluate(() => window.__perf.domNodes());
      const holdingBack = await page.evaluate(() => window.__perf.holdingBack());
      const mounted = await page.evaluate(() => window.__perf.mounted());
      const bubbles = await page.evaluate(() => window.__perf.bubbles());
      const m = await metrics(page);
      out.push({ size, viewportNodes, holdingBack, mounted, bubbles, ...m });
    } finally {
      await page.close();
    }
  }
  return out;
}

async function measureFrames(browser, origin) {
  const page = await freshPage(browser, origin);
  try {
    for (let done = 0; done < PREFILL; done += 1000) {
      await page.evaluate((n) => window.__perf.fill("assistant", n), Math.min(1000, PREFILL - done));
    }
    const run = await page.evaluate((seconds) => window.__perf.stream("assistant", seconds), FRAME_SECONDS);
    // Thirds of wall clock, so the three rows say "as the transcript got longer" rather than
    // "as more frames happened" - the later thirds have fewer frames precisely because they are slow.
    const third = (run.seconds * 1000) / 3;
    const buckets = [0, 1, 2].map((i) => {
      const inBucket = run.frames.filter((f) => f.at >= i * third && f.at < (i + 1) * third);
      return {
        seconds: `${Math.round(i * third / 1000)}-${Math.round((i + 1) * third / 1000)}`,
        frames: inBucket.length,
        eventsAtEnd: inBucket.at(-1)?.events ?? 0,
        p50: inBucket.length ? quantile(inBucket.map((f) => f.dt), 0.5) : 0,
        p95: inBucket.length ? quantile(inBucket.map((f) => f.dt), 0.95) : 0,
      };
    });
    const m = await metrics(page);
    return {
      prefill: PREFILL,
      emitted: run.emitted,
      seconds: run.seconds,
      buckets,
      ...m,
      mounted: await page.evaluate(() => window.__perf.mounted()),
    };
  } finally {
    await page.close();
  }
}

async function measureSettle(browser, origin) {
  const out = [];
  for (const size of SETTLE_SIZES) {
    const page = await freshPage(browser, origin);
    try {
      for (let done = 0; done < size; done += 1000) {
        await page.evaluate((n) => window.__perf.fill("mixed", n), Math.min(1000, size - done));
      }
      const times = await page.evaluate(() => window.__perf.settleMs("mixed", 15));
      out.push({ size, p50: quantile(times, 0.5), p95: quantile(times, 0.95) });
    } finally {
      await page.close();
    }
  }
  return out;
}

async function measureBurst(browser, origin) {
  const out = [];
  for (const size of BURST_SIZES) {
    const page = await freshPage(browser, origin);
    try {
      const ms = await page.evaluate((n) => window.__perf.burst("mixed", n), size);
      out.push({ size, ms, mounted: await page.evaluate(() => window.__perf.mounted()) });
    } finally {
      await page.close();
    }
  }
  return out;
}

async function main() {
  const server = await serveDist(DIST);
  const browser = await chromium.launch();
  const report = { label: LABEL, dist: DIST };
  try {
    if (ONLY.includes("dom")) report.dom = await measureDom(browser, server.origin);
    if (ONLY.includes("burst")) report.burst = await measureBurst(browser, server.origin);
    if (ONLY.includes("settle")) report.settle = await measureSettle(browser, server.origin);
    if (ONLY.includes("frames")) report.frames = await measureFrames(browser, server.origin);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log(`\n== transcript window [${LABEL}] ==`);
  if (report.dom) {
    console.log("\npure-assistant run (no user_message anywhere)");
    console.log("events   viewport nodes   doc nodes   heap MiB   messages   bubbles   holding back");
    for (const r of report.dom) {
      console.log(
        `${String(r.size).padStart(6)}   ${String(r.viewportNodes).padStart(14)}   ${String(r.nodes).padStart(9)}   `
        + `${r.heapMiB.toFixed(1).padStart(8)}   ${String(r.mounted).padStart(8)}   ${String(r.bubbles).padStart(7)}   ${String(r.holdingBack)}`,
      );
    }
  }
  if (report.burst) {
    console.log("\na whole conversation arriving in one render");
    console.log("events   ms to settle   messages mounted");
    for (const r of report.burst) {
      console.log(`${String(r.size).padStart(6)}   ${r.ms.toFixed(0).padStart(12)}   ${String(r.mounted).padStart(16)}`);
    }
  }
  if (report.settle) {
    console.log("\nsingle event, emit -> DOM stable (mixed transcript)");
    console.log("events   p50 ms   p95 ms");
    for (const r of report.settle) {
      console.log(`${String(r.size).padStart(6)}   ${r.p50.toFixed(1).padStart(6)}   ${r.p95.toFixed(1).padStart(6)}`);
    }
  }
  if (report.frames) {
    const f = report.frames;
    console.log(
      `\n${f.seconds.toFixed(0)} s pure-assistant stream at ~120 events/s onto ${f.prefill} existing events `
      + `(${f.emitted} emitted, ${f.mounted} mounted at end)`,
    );
    console.log("window s   frames   events   p50 ms   p95 ms     fps");
    for (const b of f.buckets) {
      console.log(
        `${b.seconds.padStart(8)}   ${String(b.frames).padStart(6)}   ${String(b.eventsAtEnd).padStart(6)}   `
        + `${b.p50.toFixed(1).padStart(6)}   ${b.p95.toFixed(1).padStart(6)}   ${(1000 / b.p50).toFixed(0).padStart(5)}`,
      );
    }
  }
  console.log(`\nJSON ${JSON.stringify(report)}`);
}

await main();

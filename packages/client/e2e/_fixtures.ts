/**
 * The `test` every gated spec imports — Playwright's, plus **one thing the browser will not tell
 * you by itself: why it died.**
 *
 * When a renderer process goes away mid-test, Playwright reports
 *
 * ```
 * Error: page.goto: Page crashed
 * ```
 *
 * and nothing else: no exit code, no memory figure, no timeline. That is the whole of the evidence
 * left by issue #66 — one occurrence in 69 CI runs of a suite nobody can reproduce locally — and it
 * is not enough to tell a renderer that ran out of memory from one that hit an access violation
 * from one the OS killed. Those have different fixes, so the next occurrence has to arrive with the
 * discriminator attached or it buys nothing.
 *
 * Chromium *does* know. `Target.targetCrashed` carries the renderer's `status` and its **process
 * exit code**, and the browser-level CDP session that receives it costs one attach per worker. The
 * exit code is the discriminator:
 *
 * | code         | meaning                                                                |
 * | ------------ | ---------------------------------------------------------------------- |
 * | `0x80000003` | `STATUS_BREAKPOINT` — a deliberate crash or a failed `CHECK` in Chromium |
 * | `0xC0000005` | `STATUS_ACCESS_VIOLATION` — a segfault in the renderer                  |
 * | `0xE0000008` | Chromium's own out-of-memory exception                                  |
 * | `0xC0000017` | `STATUS_NO_MEMORY` — the OS refused an allocation                       |
 *
 * Only the first is verified here (`crash-report.spec.ts` provokes it with `Page.crash` and asserts
 * the code arrives); the rest are Chromium/Win32 constants, quoted so a future reader has somewhere
 * to start rather than a bare number. The report prints the raw code either way — an unrecognised
 * value is data, not an error.
 *
 * The second half is the machine. #66's crash landed in the same second as four node-pty console
 * helpers dying of `AttachConsole failed` on the other worker, which is what a runner briefly out
 * of memory looks like from two different processes. Free memory is therefore sampled on a timer
 * and the recent history is attached to any failing test — the crash's, and equally the
 * scenario-ready timeout that the same window produced on another PR. If the runner was starved,
 * the timeline says so; if it had gigabytes free, that whole family of explanations is dead and the
 * next investigation starts somewhere better.
 *
 * Nothing here can fail a test that would otherwise pass: the fixtures observe, and a browser that
 * refuses a CDP session degrades to a warning.
 */
import { test as base, expect, type Browser, type CDPSession } from "@playwright/test";
import { readFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";

/** One renderer death, as Chromium describes it. */
export interface BrowserCrash {
  /** Wall clock, so the record lines up with the CI log's timestamps. */
  readonly at: string;
  readonly targetId: string;
  /** Chromium's own word for it — `crashed` in every case seen so far. */
  readonly status: string;
  /** The dead process's exit code, signed as CDP sends it. See the table above. */
  readonly errorCode: number;
  /** Free physical memory at the moment the crash was reported, in MiB. */
  readonly freeMemoryMb: number;
}

const MIB = 1024 * 1024;
/** Often enough to see a collapse, rare enough to cost nothing: `freemem()` is a syscall. */
const SAMPLE_INTERVAL_MS = 2_000;
/** Two minutes of history, which comfortably covers a 30 s test and the setup before it. */
const SAMPLE_LIMIT = 60;

function freeMemoryMb(): number {
  return Math.round(freemem() / MIB);
}

/** `-2147483645` is unreadable; `0x80000003` is a thing you can look up. */
function hex(errorCode: number): string {
  return `0x${(errorCode >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
}

/**
 * A ring of free-memory readings, sampled on an **unref'd** timer so it can never be the reason a
 * worker process stays alive.
 */
class MemoryTimeline {
  private readonly samples: number[] = [];
  private timer: NodeJS.Timeout | undefined;

  start(): void {
    this.sample();
    this.timer = setInterval(() => this.sample(), SAMPLE_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private sample(): void {
    this.samples.push(freeMemoryMb());
    if (this.samples.length > SAMPLE_LIMIT) this.samples.shift();
  }

  /** Oldest first, so the reader's eye ends on the reading closest to the failure. */
  report(): string {
    if (this.samples.length === 0) return "free memory: not sampled";
    const min = Math.min(...this.samples);
    const total = Math.round(totalmem() / MIB);
    return [
      `free memory (MiB) of ${total} total, oldest first, ${SAMPLE_INTERVAL_MS / 1000}s apart:`,
      `  ${this.samples.join(" ")}`,
      `  low-water mark ${min} MiB`,
    ].join("\n");
  }

  /** The one line worth putting in a CI log that nobody will scroll. */
  summary(): string {
    if (this.samples.length === 0) return "free memory: not sampled";
    return `free memory: low ${Math.min(...this.samples)} MiB, last ${this.samples.at(-1)} MiB, of ${Math.round(totalmem() / MIB)} MiB`;
  }
}

/** How long a failing test waits for a crash message that may still be in flight. */
const CRASH_SETTLE_MS = 500;
const CRASH_POLL_MS = 25;

/** Resolve as soon as a crash lands, or after {@link CRASH_SETTLE_MS} if none does. */
async function settleCrashes(crashes: readonly BrowserCrash[], before: number): Promise<void> {
  const deadline = Date.now() + CRASH_SETTLE_MS;
  while (crashes.length === before && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CRASH_POLL_MS));
  }
}

function describe(crash: BrowserCrash): string {
  return `target ${crash.targetId} status=${crash.status} exit=${hex(crash.errorCode)} (${crash.errorCode}) free=${crash.freeMemoryMb} MiB at ${crash.at}`;
}

/**
 * Subscribe to the browser's crash reports.
 *
 * `Target.setDiscoverTargets` is what turns them on: without it the browser session is attached but
 * silent. Returns a detach function, and `undefined` if the browser will not give us a session at
 * all — which is not a test failure, so it is reported once and dropped.
 */
async function watchCrashes(
  browser: Browser,
  onCrash: (crash: BrowserCrash) => void,
): Promise<(() => Promise<void>) | undefined> {
  let session: CDPSession | undefined;
  try {
    session = await browser.newBrowserCDPSession();
    session.on("Target.targetCrashed", (event) => {
      onCrash({
        at: new Date().toISOString(),
        targetId: String(event.targetId),
        status: String(event.status),
        errorCode: Number(event.errorCode),
        freeMemoryMb: freeMemoryMb(),
      });
    });
    await session.send("Target.setDiscoverTargets", { discover: true });
    const attached = session;
    return async () => {
      await attached.detach().catch(() => {});
    };
  } catch (error) {
    // Detached rather than dropped: `setDiscoverTargets` can fail *after* the session exists, and a
    // session nobody holds is one the worker cannot close.
    await session?.detach().catch(() => {});
    process.stderr.write(`[cadre] browser crash reporting unavailable: ${(error as Error).message}\n`);
    return undefined;
  }
}

/**
 * The version `src-tauri/tauri.conf.json` names, which is what the built bundle reports as its own
 * (`BUILD_VERSION`, via `vite.config.ts`'s `define`).
 */
const APP_VERSION: string = (
  JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8")) as { version: string }
).version;

/**
 * Runs in the page before any script: a `cadre.settings` document **read** without a
 * `lastSeenVersion` key comes back with this build's version, so the launch counts its release notes
 * as seen.
 *
 * Specs seed `cadre.settings` to set up their scenario, and a settings document with no
 * `lastSeenVersion` is how the app recognises a user from before release notes existed - who is
 * shown the current version's notes (`decideWhatsNew`). Since a release gave this version an entry,
 * that "What's new" dialog opened over every seeded boot and hid the view each spec waits for.
 *
 * The read is patched rather than the write because Playwright does not define the order in which
 * init scripts run, so a spec's own seeding script may run before this one; the app reads its
 * settings only after all of them have. Documents that already carry the key - including the app's
 * own, where it is `null` for exactly that user - are returned as stored, and `whats-new.spec.ts`,
 * which tests the dialog, does not use this fixture.
 */
function markReleaseNotesSeen(version: string): void {
  const getItem = Storage.prototype.getItem;
  Storage.prototype.getItem = function (key: string): string | null {
    const value = getItem.call(this, key);
    if (key !== "cadre.settings" || value === null) return value;
    try {
      const doc: unknown = JSON.parse(value);
      if (doc !== null && typeof doc === "object" && !Array.isArray(doc) && !("lastSeenVersion" in doc)) {
        return JSON.stringify({ ...doc, lastSeenVersion: version });
      }
    } catch {
      // Not JSON: not a settings document this can reason about, so hand it back as stored.
    }
    return value;
  };
}

interface WorkerFixtures {
  /** Every renderer death this worker's browser has reported, oldest first. */
  browserCrashes: BrowserCrash[];
  memoryTimeline: MemoryTimeline;
}

interface TestFixtures {
  /** Auto-used: turns a crash or a failure into an attachment and a line on stderr. */
  crashReport: void;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  // `provide`, not `use`: the hooks lint reads a `use(...)` call inside a function named `context`
  // as a React hook. Playwright does not care what the parameter is called.
  context: async ({ context }, provide) => {
    await context.addInitScript(markReleaseNotesSeen, APP_VERSION);
    await provide(context);
  },

  memoryTimeline: [
    // eslint-disable-next-line no-empty-pattern -- Playwright reads a fixture's first parameter as a destructuring pattern; `{}` means "needs no other fixture"
    async ({}, use) => {
      const timeline = new MemoryTimeline();
      timeline.start();
      await use(timeline);
      timeline.stop();
    },
    { scope: "worker" },
  ],

  browserCrashes: [
    async ({ browser, browserName }, use) => {
      const crashes: BrowserCrash[] = [];
      // Chromium-only: `Target.targetCrashed` is a CDP event, and the config runs chromium. A
      // future firefox/webkit project gets no crash codes rather than a broken worker.
      const detach = browserName === "chromium" ? await watchCrashes(browser, (crash) => crashes.push(crash)) : undefined;
      await use(crashes);
      await detach?.();
    },
    { scope: "worker" },
  ],

  crashReport: [
    async ({ browserCrashes, memoryTimeline }, use, testInfo) => {
      // A worker runs many tests against one browser, so only the crashes that arrive between here
      // and the end of this test belong to it.
      const before = browserCrashes.length;
      await use();
      const failed = testInfo.status !== testInfo.expectedStatus;
      // A failing test does not wait for the browser: `page.goto` rejects the moment Playwright's
      // own page session sees the crash, and `Target.targetCrashed` is a *separate* message that
      // may not have been dispatched yet. Without this, the one failure worth reporting is the one
      // most likely to be reported as "no browser crash". Bounded, and only on the failure path.
      if (failed && browserCrashes.length === before) await settleCrashes(browserCrashes, before);
      const mine = browserCrashes.slice(before);
      if (mine.length === 0 && !failed) return;

      const report = [
        mine.length > 0
          ? `${mine.length} browser crash(es) during "${testInfo.title}":`
          : `no browser crash during "${testInfo.title}" (${testInfo.status})`,
        ...mine.map((crash) => `  ${describe(crash)}`),
        memoryTimeline.report(),
      ].join("\n");
      await testInfo.attach("browser-crashes", { body: `${report}\n`, contentType: "text/plain" });

      // The attachment is in the artifact; this line is in the log, which is what somebody reading
      // a red build sees first. Only on a failure - a test that provoked its own crash and passed
      // has nothing to warn about.
      if (!failed) return;
      const crashed = mine.map((crash) => `\n[cadre] browser crash: ${describe(crash)}`).join("");
      process.stderr.write(`[cadre] ${testInfo.title}: ${memoryTimeline.summary()}${crashed}\n`);
    },
    { auto: true },
  ],
});

export { expect };

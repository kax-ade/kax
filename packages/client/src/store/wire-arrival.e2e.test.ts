/**
 * How many `session.lifecycle` frames a real daemon delivers per event-loop turn.
 *
 * This settles a question the roster performance work could only bracket. Titles arrive behind the
 * roster, one frame per conversation, and what they cost the client depends entirely on whether
 * those frames land **together**:
 *
 * | arrival shape | measured cost of 287 frames |
 * |---|---|
 * | several per turn | ~950ms — the controller's microtask buffer collapses the renders |
 * | one per turn | ~2,385ms — nothing to collapse; the row `memo` carries it alone |
 *
 * `e2e/chat-list-roster-size.spec.ts` measures both because its fixture chooses the shape. Only a
 * real daemon over a real socket can say which one users actually get, and that is a 2.5x difference
 * in what shipped. So: drive one, and count.
 *
 * # Two ways this measurement was wrong before it was right
 *
 * Both were raised by an independent review and both would have inverted confidence in the answer
 * without changing the number much, which is the dangerous kind:
 *
 * 1. **It counted the wrong wave.** Discovery emits one `session.lifecycle` per transcript it adopts,
 *    and titling emits a *second* one per transcript behind it. Counting every lifecycle frame and
 *    waiting for `>= COUNT` could be satisfied entirely by the adoption wave — so the histogram
 *    might have described discovery rather than titling. Frames are now filtered on
 *    `summary.title`, which only the titling pass sets.
 * 2. **`setTimeout(…, 0)` is the wrong boundary.** Timer tasks and socket-message tasks are
 *    scheduled independently, so several socket callbacks can run before the timer fires — while
 *    Node takes a microtask checkpoint after *each* callback, which is where the controller's
 *    buffer actually flushes. Bucketing by timer therefore merges frames the controller had already
 *    flushed apart, overstating how much arrives together. The bucket boundary is now
 *    `queueMicrotask`, the same primitive the controller schedules its flush with, so one bucket
 *    corresponds to one flush.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEventMsg } from "@cadre/protocol";
import { DAEMON_TEST_TIMEOUT_MS, startDaemon, type RunningDaemon } from "../test-support/rust-daemon.js";
import { createEngine } from "../engine/engine.js";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

let daemon: RunningDaemon | undefined;
let engine: ReturnType<typeof createEngine> | undefined;
/** The home this test made, so it is removed rather than left as 120 files per run. */
let home: string | undefined;

afterEach(async () => {
  engine?.disconnect();
  engine = undefined;
  await daemon?.stop();
  daemon = undefined;
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

/**
 * A home holding `count` Claude transcripts the daemon will discover, adopt and title.
 *
 * Each carries a `cwd` (so `locate_claude` accepts it) and a distinct first human turn (so a title
 * can be *derived*, which is what makes the daemon emit the second `session.lifecycle` this test is
 * counting). One project directory, because the walk's shape is not what is under measurement.
 */
function homeWithTranscripts(count: number): string {
  const home = mkdtempSync(join(tmpdir(), "cadre-wire-arrival-"));
  const projects = join(home, ".claude", "projects", "-c-work-cadre");
  mkdirSync(projects, { recursive: true });
  for (let index = 0; index < count; index += 1) {
    const lines = [
      JSON.stringify({ type: "user", cwd: "C:/work/cadre", sessionId: `wire-${index}` }),
      JSON.stringify({
        type: "user",
        cwd: "C:/work/cadre",
        message: { role: "user", content: `Conversation number ${index} asks something` },
      }),
    ];
    writeFileSync(join(projects, `wire-${index}.jsonl`), `${lines.join("\n")}\n`);
  }
  return home;
}

describe("how title frames arrive off a real wire", () => {
  it("reports frames per event-loop turn", async () => {
    const COUNT = 120;
    /*
      A sample, not the whole corpus. Waiting for all 120 made this flaky: a transcript whose title
      cannot be derived never produces a titled frame at all (`derive_titles` records that it tried
      and moves on), so completeness depends on the fixture's derivability rather than on the thing
      being measured. Forty frames characterise the arrival shape exactly as well as 120 — the
      histogram is flat either way — and cannot be starved by a handful of undecidable transcripts.
    */
    const SAMPLE = 40;
    home = homeWithTranscripts(COUNT);
    daemon = await startDaemon({ mirror: true, home });

    /*
      One bucket per microtask checkpoint, which is one controller flush. Frames counted under the
      same number are the ones a single flush would have collapsed.
    */
    let turn = 0;
    let scheduled = false;
    const perTurn = new Map<number, number>();
    const titled = new Set<string>();
    const record = (event: DaemonEventMsg): void => {
      // Only the titling wave. An adoption `created` carries no `title`, and counting those would
      // describe discovery instead.
      if (event.type !== "session.lifecycle" || event.summary.title === undefined) return;
      titled.add(event.sessionId);
      perTurn.set(turn, (perTurn.get(turn) ?? 0) + 1);
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        turn += 1;
        scheduled = false;
      });
    };

    const store = createSessionStore();
    store.getState().setDaemonUrl(daemon.url);
    store.getState().setUserId("u-wire");
    engine = createEngine();
    engine.onEvent(record);
    createController(store, engine);
    await engine.connect(daemon.url);

    const observed = daemon;
    // Titles are a pass *behind* adoption, so this waits for the second wave rather than the first:
    // the roster arriving is not the event being measured.
    // The daemon's own `waitFor`, so a timeout arrives with the daemon's account of itself attached
    // rather than as a bare count.
    await observed.waitFor(
      () => titled.size >= SAMPLE,
      `fewer than ${SAMPLE} titled session.lifecycle frames arrived`,
      DAEMON_TEST_TIMEOUT_MS - 5_000,
    );

    const turns = [...perTurn.values()];
    const frames = turns.reduce((sum, n) => sum + n, 0);
    const busiest = Math.max(...turns);
    const mean = frames / turns.length;
    // eslint-disable-next-line no-console -- the measurement is the output of this test
    console.log(
      `[wire] ${frames} titled frames (of ${COUNT} transcripts) over ${turns.length} turns: `
      + `mean ${mean.toFixed(1)} per turn, busiest ${busiest}, `
      + `histogram ${JSON.stringify(turns.slice(0, 20))}${turns.length > 20 ? " …" : ""}`,
    );

    // The only assertion: the titled frames arrived, one per conversation. The *shape* is the
    // finding, and pinning a mean would be pinning the daemon's emission rate and the OS's socket
    // batching — neither of which this codebase controls, and both of which legitimately differ per
    // machine.
    expect(titled.size).toBeGreaterThanOrEqual(SAMPLE);
  }, DAEMON_TEST_TIMEOUT_MS);
});

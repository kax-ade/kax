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
import { DAEMON_TEST_TIMEOUT_MS, helloFor, startDaemon, type RunningDaemon } from "../test-support/rust-daemon.js";
import { createEngine } from "../engine/engine.js";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

let daemon: RunningDaemon | undefined;
let second: RunningDaemon | undefined;
/** A state directory that outlives a daemon's own root, so a second boot can inherit it. */
let kept: string | undefined;
let engine: ReturnType<typeof createEngine> | undefined;
let controller: ReturnType<typeof createController> | undefined;
/** The home this test made, so it is removed rather than left as 120 files per run. */
let home: string | undefined;

afterEach(async () => {
  controller?.dispose?.();
  controller = undefined;
  await engine?.disconnect();
  engine = undefined;
  await daemon?.stop();
  daemon = undefined;
  await second?.stop();
  second = undefined;
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
  home = undefined;
  if (kept !== undefined) rmSync(kept, { recursive: true, force: true });
  kept = undefined;
});

/**
 * A home holding `count` Claude transcripts the daemon will discover, adopt and title.
 *
 * Each carries a `cwd` (so `locate_claude` accepts it) and a distinct first human turn (so a title
 * can be *derived*, which is what makes the daemon emit the second `session.lifecycle` this test is
 * counting). One project directory, because the walk's shape is not what is under measurement.
 */
function writeTranscripts(home: string, count: number): void {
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
}

function homeWithTranscripts(count: number): string {
  const home = mkdtempSync(join(tmpdir(), "cadre-wire-arrival-"));
  writeTranscripts(home, count);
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
    home = homeWithTranscripts(0);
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
    controller = createController(store, engine);
    // Authenticated: the daemon requires its loopback token by default (#746).
    await engine.connect(daemon.url, { handshake: () => helloFor(daemon!.url, "u-wire", "wire") });
    // Discovery can finish while the daemon starts. Publish the corpus after the listener connects.
    writeTranscripts(home, COUNT);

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

/**
 * Whether the title storm is a cost per **boot** or a cost per **corpus**.
 *
 * It decides whether batching these frames at the daemon is worth a protocol change. The client can
 * only make each frame cheap — ~6.9ms, so ~2s for 287 — and the wire measurement above shows they
 * arrive one at a time, so there is nothing left to coalesce. Emitting *fewer* is the only lever
 * left, and how much it is worth depends entirely on how often the storm happens.
 *
 * `crates/cadre-daemon-support/src/mirror_title.rs` persists each derived title beside the size it
 * was derived at, and `derive_titles` re-derives only what has **grown**. If that works, a second
 * daemon over the same state directory should emit almost nothing, and the storm is a one-off per
 * corpus rather than something a user meets every launch.
 */
describe("whether a second boot pays for titles again", () => {
  it("re-derives almost nothing when the titles are already remembered", async () => {
    const COUNT = 60;
    home = homeWithTranscripts(COUNT);

    /*
      The daemon's own account of its titling pass, not the client's.

      Counting frames that *carry* a title cannot answer this: on a second boot the memo is applied
      at registration, so the adoption frames carry titles too and the count is identical for two
      completely different reasons. (It measured 57 and 57, which is what exposed the mistake — the
      same wave-confusion an earlier version of the test above had.) `CADRE_TIMING` makes the daemon
      report how many entries the titling pass actually took, which is the quantity in question.
    */
    const passes = (which: RunningDaemon): number[] =>
      [...which.output().matchAll(/mirror\.derive_titles [\d.]+ms n=(\d+)/g)]
        .map((match) => Number(match[1]));
    const derived = (which: RunningDaemon): number =>
      passes(which).reduce((sum, n) => sum + n, 0);

    /**
     * Connect a client, wait for `until`, and disconnect — even if the wait throws.
     *
     * Discovery only titles what it has adopted, and it adopts because a client is attached, so the
     * connection is part of the measurement rather than incidental. `try/finally` because a wait
     * that times out otherwise leaves a live socket for `afterEach` to know nothing about.
     */
    const withClient = async (
      which: RunningDaemon,
      until: () => Promise<void>,
    ): Promise<void> => {
      const store = createSessionStore();
      store.getState().setDaemonUrl(which.url);
      store.getState().setUserId("u-wire");
      const own = createEngine();
      const ownController = createController(store, own);
      try {
        await own.connect(which.url, { handshake: () => helloFor(which.url, "u-wire", "wire") });
        await until();
      } finally {
        ownController.dispose?.();
        await own.disconnect();
      }
    };

    /*
      A state directory of **our** own, outside the daemon's root.

      `stop()` removes that root wholesale, so the first daemon's own `stateDir` — which lives inside
      it — is gone by the time a second boot could reuse it. Handing it back produced two cold boots
      and a confident "the memo does not work", when a daemon driven by hand over a persistent
      directory derives 30 on the first boot and 0 on the second.
    */
    kept = mkdtempSync(join(tmpdir(), "cadre-wire-state-"));
    daemon = await startDaemon({ mirror: true, home, stateDir: kept, env: { CADRE_TIMING: "1" } });
    const cold = daemon;
    await withClient(cold, async () => {
      // The **whole corpus**, not merely a pass with something in it. `> 0` would be satisfied by a
      // single-transcript pass, and `first` would then be 1 — against which a second-boot zero
      // proves nothing at all. (Raised by an independent review.)
      await cold.waitFor(
        () => derived(cold) >= COUNT,
        `the cold boot titled fewer than ${COUNT} transcripts`,
        40_000,
      );
      // Then a window for a further pass that was going to happen anyway, so `first` is the total
      // rather than the first instalment of it.
      await new Promise((resolve) => setTimeout(resolve, 6_000));
    });
    const first = derived(daemon);
    await daemon.stop();
    daemon = undefined;

    // Same corpus, same state directory: everything the first boot derived is on disk.
    second = await startDaemon({ mirror: true, home, stateDir: kept, env: { CADRE_TIMING: "1" } });
    const warm = second;
    await withClient(warm, async () => {
      /*
        Wait for the titling pass to have **run**, not for a count to appear.

        This is the difference between a measurement and a tautology. The answer expected here is
        zero, and `derived()` is also zero when the daemon never got that far, when `CADRE_TIMING`
        did not take, and when the regex stopped matching — so asserting on the count alone would
        pass for three reasons that have nothing to do with the memo. A *pass line* is the evidence
        that the pass happened; its `n` is then worth reading. (Raised by an independent review.)
      */
      await warm.waitFor(
        () => passes(warm).length > 0,
        "the second boot never ran a titling pass, so its zero would mean nothing",
        40_000,
      );
      await new Promise((resolve) => setTimeout(resolve, 8_000));
    });
    const again = derived(warm);
    expect(
      passes(warm).length,
      "the second boot must be observed running titling passes for its count to mean anything",
    ).toBeGreaterThan(0);

    console.log(`[wire] titles derived: ${first} on a cold boot, ${again} on a second over the same state`);
    expect(first).toBeGreaterThan(0);
    // The claim `mirror_title.rs` makes: a restart inherits the memo instead of rebuilding it.
    expect(again).toBeLessThan(first / 2);
  }, DAEMON_TEST_TIMEOUT_MS * 3);
});

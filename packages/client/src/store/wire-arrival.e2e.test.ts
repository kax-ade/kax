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
 * A macrotask boundary is `setTimeout(…, 0)`. Frames delivered in one synchronous run of the
 * transport's message handling share a turn and are collapsible; frames separated by a timer are
 * not. Counting turns rather than frames is the whole measurement.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEventMsg } from "@cadre/protocol";
import { DAEMON_TEST_TIMEOUT_MS, startDaemon, type RunningDaemon } from "../test-support/rust-daemon.js";
import { createEngine } from "../engine/engine.js";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";

let daemon: RunningDaemon | undefined;
let engine: ReturnType<typeof createEngine> | undefined;

afterEach(async () => {
  engine?.disconnect();
  engine = undefined;
  await daemon?.stop();
  daemon = undefined;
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
    daemon = await startDaemon({ mirror: true, home: homeWithTranscripts(COUNT) });

    /*
      Frames are stamped with the turn they arrived in. `turn` advances from a timer, so every frame
      counted under one number reached the handler in a single synchronous run — which is exactly the
      condition the controller's microtask buffer needs to collapse them.
    */
    let turn = 0;
    let scheduled = false;
    const perTurn = new Map<number, number>();
    const record = (event: DaemonEventMsg): void => {
      if (event.type !== "session.lifecycle") return;
      perTurn.set(turn, (perTurn.get(turn) ?? 0) + 1);
      if (scheduled) return;
      scheduled = true;
      setTimeout(() => {
        turn += 1;
        scheduled = false;
      }, 0);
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
      () => [...perTurn.values()].reduce((sum, n) => sum + n, 0) >= COUNT,
      `fewer than ${COUNT} session.lifecycle frames arrived`,
      DAEMON_TEST_TIMEOUT_MS - 5_000,
    );

    const turns = [...perTurn.values()];
    const frames = turns.reduce((sum, n) => sum + n, 0);
    const busiest = Math.max(...turns);
    const mean = frames / turns.length;
    // eslint-disable-next-line no-console -- the measurement is the output of this test
    console.log(
      `[wire] ${frames} session.lifecycle frames over ${turns.length} turns: `
      + `mean ${mean.toFixed(1)} per turn, busiest ${busiest}, `
      + `histogram ${JSON.stringify(turns.slice(0, 20))}${turns.length > 20 ? " …" : ""}`,
    );

    // The only assertion: the frames arrived. The shape is the *finding*, and pinning a mean would
    // be pinning the daemon's emission rate and the OS's socket batching, neither of which this
    // codebase controls and both of which legitimately differ per machine.
    expect(frames).toBeGreaterThanOrEqual(COUNT);
  }, DAEMON_TEST_TIMEOUT_MS);
});

/**
 * #1477: the update download's speed and time left. A download at 44 KB/s arrives in bursts, so
 * these pin the smoothing, the stall behaviour and the "unknown" answers rather than one happy path.
 */
import { describe, expect, it } from "vitest";
import {
  MIN_WINDOW_MS,
  advanceEstimate,
  describeEstimate,
  etaMessage,
  startEstimate,
  type RateState,
} from "./updateProgress.js";

/** Feed `[ms, bytes]` reports into a fresh estimate. */
function run(total: number | null, reports: [number, number][]): RateState {
  return reports.reduce((state, [at, bytes]) => advanceEstimate(state, bytes, total, at), startEstimate(0));
}

describe("update download estimate", () => {
  it("measures a steady speed and the time left from it", () => {
    // 50 KB/s for ten seconds, reported every 250 ms.
    const reports: [number, number][] = Array.from({ length: 40 }, (_, i) => [(i + 1) * 250, (i + 1) * 12_500]);
    const estimate = describeEstimate(run(1_000_000, reports));
    expect(estimate.downloaded).toBe(500_000);
    expect(estimate.fraction).toBeCloseTo(0.5);
    expect(estimate.bytesPerSecond).toBeCloseTo(50_000);
    expect(estimate.secondsLeft).toBeCloseTo(10);
  });

  it("smooths a bursty connection instead of echoing each burst", () => {
    // Alternating 100 KB and nothing per second: an average of 50 KB/s, instantaneous 0 or 100.
    const reports: [number, number][] = [];
    let bytes = 0;
    for (let second = 1; second <= 30; second += 1) {
      if (second % 2 === 1) bytes += 100_000;
      reports.push([second * 1000, bytes]);
    }
    const speed = describeEstimate(run(null, reports)).bytesPerSecond ?? 0;
    expect(speed).toBeGreaterThan(35_000);
    expect(speed).toBeLessThan(65_000);
  });

  it("follows a real change in speed within a few seconds", () => {
    const fast: [number, number][] = Array.from({ length: 20 }, (_, i) => [(i + 1) * 500, (i + 1) * 50_000]);
    const slowStart = fast[fast.length - 1]!;
    const slow: [number, number][] = Array.from({ length: 30 }, (_, i) => [slowStart[0] + (i + 1) * 500, slowStart[1] + (i + 1) * 5_000]);
    const speed = describeEstimate(run(null, [...fast, ...slow])).bytesPerSecond ?? 0;
    expect(speed).toBeLessThan(20_000);
  });

  it("has no speed until a whole window has been measured", () => {
    const estimate = describeEstimate(run(1_000_000, [[MIN_WINDOW_MS - 1, 4_000]]));
    expect(estimate.downloaded).toBe(4_000);
    expect(estimate.bytesPerSecond).toBeNull();
    expect(estimate.secondsLeft).toBeNull();
  });

  it("reports an unknown total as unknown: no fraction and no time left, but still a speed", () => {
    const estimate = describeEstimate(run(null, [[1000, 40_000], [2000, 80_000]]));
    expect(estimate.total).toBeNull();
    expect(estimate.fraction).toBeNull();
    expect(estimate.bytesPerSecond).toBeCloseTo(40_000);
    expect(estimate.secondsLeft).toBeNull();
  });

  it("lets a stalled download's speed fall, and gives up on time left rather than inventing one", () => {
    let state = run(1_000_000, [[1000, 50_000], [2000, 100_000]]);
    for (let at = 3000; at <= 30_000; at += 1000) state = advanceEstimate(state, 100_000, 1_000_000, at);
    const estimate = describeEstimate(state);
    expect(estimate.bytesPerSecond ?? Infinity).toBeLessThan(1_000);
    expect(estimate.secondsLeft).toBeNull();
  });

  it("never runs backwards on a late report, and never passes 100%", () => {
    const state = run(1_000, [[1000, 800], [1500, 300], [2000, 1_200]]);
    const estimate = describeEstimate(state);
    expect(estimate.downloaded).toBe(1_000);
    expect(estimate.fraction).toBe(1);
    expect(estimate.secondsLeft).toBe(0);
  });
});

describe("etaMessage", () => {
  it("rounds up, in fives under a minute", () => {
    expect(etaMessage(3)).toEqual({ key: "etaSeconds", params: { seconds: 5 } });
    expect(etaMessage(41)).toEqual({ key: "etaSeconds", params: { seconds: 45 } });
    expect(etaMessage(61)).toEqual({ key: "etaMinutes", params: { minutes: 2 } });
    expect(etaMessage(14 * 60)).toEqual({ key: "etaMinutes", params: { minutes: 14 } });
    expect(etaMessage(2 * 3600 + 5 * 60 + 1)).toEqual({ key: "etaHours", params: { hours: 2, minutes: 6 } });
  });
});

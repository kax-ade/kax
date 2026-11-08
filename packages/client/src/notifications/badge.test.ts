import { describe, expect, it } from "vitest";
import { writeAppBadge } from "./badge.js";
describe("app badge ordering", () => {
  it("finishes a slow old update before a newer store clears the badge", async () => {
    const calls: number[] = [];
    let finish!: () => void;
    const old = writeAppBadge({ show: async () => {}, onActivated: () => () => {}, setBadgeCount: async (count) => { await new Promise<void>((resolve) => { finish = resolve; }); calls.push(count); } }, 3);
    const current = writeAppBadge({ show: async () => {}, onActivated: () => () => {}, setBadgeCount: async (count) => { calls.push(count); } }, 0);
    await Promise.resolve(); await Promise.resolve();
    expect(calls).toEqual([]);
    finish();
    await old; await current;
    expect(calls).toEqual([3, 0]);
  });
});

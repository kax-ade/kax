import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTranscriptFirstPaint } from "./firstPaint.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("a conversation's first visible paint", () => {
  it("settles late-arriving history while the separate loading state is shown", async () => {
    const { result, rerender } = renderHook(({ available }) => useTranscriptFirstPaint("local/a", available, available),
      { initialProps: { available: false } });
    await advance(500);
    expect(result.current).toEqual({ visible: false, loading: true });
    rerender({ available: true });
    expect(result.current.visible).toBe(false);
    await advance(40);
    expect(result.current).toEqual({ visible: true, loading: false });
    rerender({ available: false });
    expect(result.current).toEqual({ visible: true, loading: false });
  });

  it("keeps even ready history hidden until the short settling period and layout frames finish", async () => {
    const { result } = renderHook(() => useTranscriptFirstPaint("local/a", true));
    expect(result.current.visible).toBe(false);
    await advance(199);
    expect(result.current.visible).toBe(false);
    await advance(1);
    expect(result.current.visible).toBe(false);
    await advance(40);
    expect(result.current.visible).toBe(true);
  });

  it("uses the deadline when the index never answers, then stays visible during updates", async () => {
    const { result, rerender } = renderHook(({ ready }) => useTranscriptFirstPaint("local/a", ready), { initialProps: { ready: false } });
    await advance(249);
    expect(result.current.visible).toBe(false);
    await advance(1);
    await advance(40);
    expect(result.current.visible).toBe(true);
    rerender({ ready: true });
    rerender({ ready: false });
    expect(result.current.visible).toBe(true);
  });

  it("reveals an index that arrives inside the settling window", async () => {
    const { result, rerender } = renderHook(({ ready }) => useTranscriptFirstPaint("local/a", ready), { initialProps: { ready: false } });
    await advance(220);
    expect(result.current.visible).toBe(false);
    rerender({ ready: true });
    await advance(40);
    expect(result.current.visible).toBe(true);
  });

  it("resets immediately on a rapid A-B-A switch and cancels old reveal frames", async () => {
    const { result, rerender } = renderHook(({ key }) => useTranscriptFirstPaint(key, true), { initialProps: { key: "local/a" } });
    await advance(200);
    await advance(40);
    expect(result.current.visible).toBe(true);
    rerender({ key: "local/b" });
    expect(result.current.visible).toBe(false);
    await advance(200);
    rerender({ key: "local/a" });
    expect(result.current.visible).toBe(false);
    await advance(40);
    expect(result.current.visible).toBe(false);
    await advance(160);
    await advance(40);
    expect(result.current.visible).toBe(true);
  });
});

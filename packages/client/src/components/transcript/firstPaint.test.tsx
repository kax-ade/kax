import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTranscriptFirstPaint } from "./firstPaint.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); Reflect.deleteProperty(document, "fonts"); });
const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
function renderPaint<Props>(render: (props: Props) => ReturnType<typeof useTranscriptFirstPaint>, options?: { initialProps: Props }) {
  const hook = renderHook(render, options);
  Object.assign(hook.result.current.ref, { current: document.createElement("div") });
  return hook;
}

describe("a conversation's first visible paint", () => {
  it("reveals ready history after two stable frames without a minimum wait", async () => {
    const { result } = renderPaint(() => useTranscriptFirstPaint("local/a", true));
    expect(result.current.visible).toBe(false);
    await advance(16);
    expect(result.current.visible).toBe(false);
    await advance(32);
    expect(result.current.visible).toBe(true);
  });

  it("reveals available cached history without waiting for a fresh index", async () => {
    const { result, rerender } = renderPaint(({ available }) => useTranscriptFirstPaint("local/a", available),
      { initialProps: { available: true } });
    await advance(48);
    expect(result.current.visible).toBe(true);
    rerender({ available: false });
    await advance(300);
    expect(result.current.visible).toBe(true);
    expect(result.current.loading).toBe(false);
  });

  it("settles cold history immediately after it arrives, preserving the loading state until then", async () => {
    const { result, rerender } = renderPaint(({ available }) => useTranscriptFirstPaint("local/a", available),
      { initialProps: { available: false } });
    await advance(100);
    expect(result.current.loading).toBe(false);
    await advance(400);
    expect(result.current.loading).toBe(true);
    expect(result.current.visible).toBe(false);
    rerender({ available: true });
    expect(result.current.visible).toBe(false);
    await advance(48);
    expect(result.current.visible).toBe(true);
  });

  it("restarts the frame comparison when scroll geometry changes", async () => {
    const { result } = renderPaint(() => useTranscriptFirstPaint("local/a", true));
    const viewport = document.createElement("div");
    Object.assign(result.current.ref, { current: viewport });
    await advance(16);
    viewport.scrollTop = 100;
    await advance(16);
    expect(result.current.visible).toBe(false);
    await advance(16);
    expect(result.current.visible).toBe(true);
  });

  it("waits for fonts but bounds a stalled font load once history is available", async () => {
    Object.defineProperty(document, "fonts", { configurable: true, value: { status: "loading" } });
    const { result } = renderPaint(() => useTranscriptFirstPaint("local/a", true));
    await advance(240);
    expect(result.current.visible).toBe(false);
    await advance(32);
    expect(result.current.visible).toBe(true);
  });

  it("reveals as soon as fonts finish and two frames match", async () => {
    const fonts = { status: "loading" };
    Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
    const { result } = renderPaint(() => useTranscriptFirstPaint("local/a", true));
    await advance(48);
    expect(result.current.visible).toBe(false);
    fonts.status = "loaded";
    await advance(32);
    expect(result.current.visible).toBe(true);
  });

  it("resets immediately on a rapid A-B-A switch and cancels old reveal frames", async () => {
    const { result, rerender } = renderPaint(({ key }) => useTranscriptFirstPaint(key, true), { initialProps: { key: "local/a" } });
    await advance(48);
    expect(result.current.visible).toBe(true);
    rerender({ key: "local/b" });
    expect(result.current.visible).toBe(false);
    rerender({ key: "local/a" });
    expect(result.current.visible).toBe(false);
    // With a mounted steady container, the post-layout-effect baseline is already captured, so
    // one unchanged animation frame is enough to reveal without waiting a second hidden frame.
    await advance(16);
    expect(result.current.visible).toBe(true);
  });

  it("defers reveal on a mounted container if layout shifts before the first frame", async () => {
    const { result, rerender } = renderPaint(({ key }) => useTranscriptFirstPaint(key, true), { initialProps: { key: "local/a" } });
    await advance(48);
    expect(result.current.visible).toBe(true);
    const viewport = result.current.ref.current!;
    rerender({ key: "local/b" });
    expect(result.current.visible).toBe(false);
    // Scroll position shifts after commit before the first rAF: must wait until consecutive frames match.
    viewport.scrollTop = 120;
    await advance(16);
    expect(result.current.visible).toBe(false);
    await advance(16);
    expect(result.current.visible).toBe(true);
  });

  it("keeps a background pane hidden until it has a measurable layout", async () => {
    const { result } = renderPaint(() => useTranscriptFirstPaint("local/a", true));
    const measure = vi.spyOn(result.current.ref.current!, "getBoundingClientRect").mockReturnValue(new DOMRect());
    result.current.ref.current!.style.display = "none";
    await advance(300);
    expect(result.current.visible).toBe(false);
    result.current.ref.current!.style.display = "flex";
    measure.mockReturnValue(new DOMRect(0, 0, 800, 600));
    await advance(32);
    expect(result.current.visible).toBe(true);
  });
});

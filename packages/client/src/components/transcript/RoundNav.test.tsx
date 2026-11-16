import { useLayoutEffect, useRef } from "react";
import { act, fireEvent, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoundNav } from "./RoundNav.js";

let intersections: IntersectionObserverCallback[];
let resizes: ResizeObserverCallback[];

beforeEach(() => {
  intersections = [];
  resizes = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { intersections.push(callback); }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resizes.push(callback); }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

function Fixture({ count = 6, total = count }: { count?: number; total?: number }) {
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const viewport = frame.current!.querySelector<HTMLElement>("[data-transcript-viewport]")!;
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 600 },
      scrollHeight: { configurable: true, value: count * 200 },
    });
    viewport.getBoundingClientRect = () => ({ top: 0, bottom: 600 }) as DOMRect;
    viewport.querySelectorAll<HTMLElement>("[data-round]").forEach((element, index) => {
      element.getBoundingClientRect = () => ({
        top: index * 200 - viewport.scrollTop,
        bottom: (index + 1) * 200 - viewport.scrollTop,
      }) as DOMRect;
      element.querySelector<HTMLElement>("[data-turn='user']")!.getBoundingClientRect = () => ({
        top: index * 200 - viewport.scrollTop,
        bottom: index * 200 + 60 - viewport.scrollTop,
      }) as DOMRect;
    });
  });
  return <div ref={frame}>
    <RoundNav rounds={Array.from({ length: total }, (_, i) => ({ key: `r${i}`, index: i, prompt: `prompt ${i}`, outcome: undefined }))}
      runningKey={undefined} sessionId="s" frameRef={frame} onReveal={() => {}} />
    <div data-transcript-viewport>{Array.from({ length: count }, (_, i) => <div key={i} data-round={`r${i}`}><div data-turn="user">prompt {i}</div><div data-turn="assistant">response {i}</div></div>)}</div>
  </div>;
}

const viewport = () => document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
const active = () => [...document.querySelectorAll("[data-round-dot-active]")].map((dot) => dot.getAttribute("data-round-dot"));
function intersectFirst() {
  act(() => intersections.forEach((callback) => callback([
    { target: document.querySelector("[data-round]")!, isIntersecting: true } as IntersectionObserverEntry,
  ], {} as IntersectionObserver)));
}

describe("visible history dots", () => {
  it("marks rounds 4th, 3rd and 2nd from last together when they are visible away from the chat bottom", () => {
    render(<Fixture />);
    viewport().scrollTop = 400;
    fireEvent.scroll(viewport());
    expect(active()).toEqual(["r2", "r3", "r4"]);
    intersectFirst();
    expect(active()).toEqual(["r2", "r3", "r4"]);
  });

  it("updates the whole visible range when scrolling down and back up", () => {
    render(<Fixture />);
    expect(active()).toEqual(["r0", "r1", "r2"]);
    viewport().scrollTop = 600;
    fireEvent.scroll(viewport());
    expect(active()).toEqual(["r3", "r4", "r5"]);
    viewport().scrollTop = 0;
    fireEvent.scroll(viewport());
    expect(active()).toEqual(["r0", "r1", "r2"]);
  });

  it("marks a round whose user message is above the viewport while its agent response is still visible", () => {
    render(<Fixture />);
    viewport().scrollTop = 100;
    fireEvent.scroll(viewport());
    expect(document.querySelector("[data-turn='user']")!.getBoundingClientRect().bottom).toBeLessThan(0);
    expect(active()).toEqual(["r0", "r1", "r2", "r3"]);
  });

  it("marks every round in a short conversation immediately and excludes later unloaded rounds", () => {
    render(<Fixture count={3} total={8} />);
    expect(active()).toEqual(["r0", "r1", "r2"]);
  });

  it("updates the range after a viewport resize without scrolling", () => {
    render(<Fixture />);
    Object.defineProperty(viewport(), "clientHeight", { configurable: true, value: 400 });
    act(() => resizes.forEach((callback) => callback([], {} as ResizeObserver)));
    expect(active()).toEqual(["r0", "r1"]);
  });

  it("does not replace the visible range with an offscreen clicked dot", () => {
    render(<Fixture />);
    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-round-dot='r5']")!);
    expect(active()).toEqual(["r0", "r1", "r2"]);
  });

  it("blurs a mouse-clicked dot so its row outline does not remain", async () => {
    const user = userEvent.setup();
    render(<Fixture />);
    const dot = document.querySelector<HTMLButtonElement>("[data-round-dot='r0']")!;

    await user.click(dot);

    expect(document.activeElement).not.toBe(dot);
  });

  it("keeps keyboard focus after activating a dot", async () => {
    const user = userEvent.setup();
    render(<Fixture />);
    const dot = document.querySelector<HTMLButtonElement>("[data-round-dot='r0']")!;
    act(() => dot.focus());

    await user.keyboard("{Enter}");

    expect(document.activeElement).toBe(dot);
  });
});

import { useLayoutEffect, useRef } from "react";
import { act, fireEvent, render } from "@testing-library/react";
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

function Fixture({ count = 3, total = count, height = 1200 }: { count?: number; total?: number; height?: number }) {
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const viewport = frame.current!.querySelector<HTMLElement>("[data-transcript-viewport]")!;
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 600 },
      scrollHeight: { configurable: true, value: height },
    });
    viewport.getBoundingClientRect = () => ({ top: 0, bottom: 600 }) as DOMRect;
    viewport.querySelectorAll<HTMLElement>("[data-round]").forEach((element, index) => {
      // Three short final rounds all fit in the viewport at the end. Only the first intersects
      // the top reading band, which used to leave its dot selected even at the bottom.
      element.getBoundingClientRect = () => ({
        top: height - 600 + index * 180 - viewport.scrollTop,
        bottom: height - 420 + index * 180 - viewport.scrollTop,
      }) as DOMRect;
    });
  });
  return <div ref={frame}>
    <RoundNav rounds={Array.from({ length: total }, (_, i) => ({ key: `r${i}`, index: i, prompt: `prompt ${i}`, outcome: undefined }))}
      runningKey={undefined} sessionId="s" frameRef={frame} onReveal={() => {}} />
    <div data-transcript-viewport>{Array.from({ length: count }, (_, i) => <div key={i} data-round={`r${i}`}>prompt {i}</div>)}</div>
  </div>;
}

const viewport = () => document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
const active = () => document.querySelector("[data-round-dot-active]")?.getAttribute("data-round-dot");
function intersectFirst() {
  act(() => intersections.forEach((callback) => callback([
    { target: document.querySelector("[data-round]")!, isIntersecting: true } as IntersectionObserverEntry,
  ], {} as IntersectionObserver)));
}

describe("current history dot", () => {
  it("selects the last of three user rounds on manual scroll to bottom without another intersection callback", () => {
    render(<Fixture />);
    viewport().scrollTop = 580;
    intersectFirst();
    expect(active()).toBe("r0");
    viewport().scrollTop = 600;
    fireEvent.scroll(viewport());
    expect(active()).toBe("r2");
    // A late observer delivery must not overwrite the bottom selection with the first round.
    intersectFirst();
    expect(active()).toBe("r2");
    viewport().scrollTop = 580;
    fireEvent.scroll(viewport());
    expect(active()).toBe("r0");
  });

  it("selects the last round immediately when the conversation fits the viewport", () => {
    render(<Fixture height={600} />);
    expect(active()).toBe("r2");
    intersectFirst();
    expect(active()).toBe("r2");
  });

  it("selects the last mounted round when the rail also contains later unloaded rounds", () => {
    render(<Fixture total={5} />);
    viewport().scrollTop = 600;
    fireEvent.scroll(viewport());
    expect(active()).toBe("r2");
  });

  it("rechecks the end when the viewport resizes without scrolling", () => {
    render(<Fixture />);
    viewport().scrollTop = 580;
    intersectFirst();
    Object.defineProperty(viewport(), "clientHeight", { configurable: true, value: 620 });
    act(() => resizes.forEach((callback) => callback([], {} as ResizeObserver)));
    expect(active()).toBe("r2");
  });
});

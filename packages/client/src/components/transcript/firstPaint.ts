import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** Let history, fonts and bottom alignment settle while the transcript still occupies its layout. */
export function useTranscriptFirstPaint(key: string, available: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [opening, setOpening] = useState({ key });
  if (opening.key !== key) setOpening({ key });
  const [loadingOpening, setLoadingOpening] = useState<object>();
  const [visible, setVisible] = useState<object>();
  useEffect(() => {
    const timer = setTimeout(() => setLoadingOpening(opening), 250);
    return () => clearTimeout(timer);
  }, [opening]);
  useLayoutEffect(() => {
    if (!available || visible === opening) return;
    const started = performance.now();
    let frame = 0;
    const measure = (): string | undefined => {
      const viewport = ref.current?.querySelector<HTMLElement>("[data-transcript-viewport]") ?? ref.current;
      const box = viewport?.getBoundingClientRect();
      let hidden = false;
      if (box?.width === 0 || box?.height === 0) {
        for (let parent: HTMLElement | null = viewport; parent; parent = parent.parentElement) {
          if (getComputedStyle(parent).display === "none") { hidden = true; break; }
        }
      }
      if (!box || hidden) return undefined;
      return [box.x, box.y, box.width, box.height,
        viewport!.scrollHeight, viewport!.scrollWidth, viewport!.scrollTop].join(",");
    };
    // Child layout effects (including `TranscriptThread`'s initial bottom-scroll) have already
    // run before this parent layout effect. Capturing the baseline synchronously lets a steady
    // transcript reveal on the very first animation frame instead of waiting two frames hidden,
    // while any reflow or scroll change before that frame still defers until consecutive frames match.
    let previous: string | undefined = document.fonts?.status !== "loading" ? measure() : undefined;
    const sample = () => {
      const layout = measure();
      if (layout === undefined) {
        previous = undefined;
        frame = requestAnimationFrame(sample);
        return;
      }
      const fontsReady = document.fonts?.status !== "loading";
      // Compare actual geometry and scroll position; merely waiting two frames misses reflow.
      if ((fontsReady && previous === layout) || performance.now() - started >= 250) {
        setVisible(opening);
        return;
      }
      previous = fontsReady ? layout : undefined;
      frame = requestAnimationFrame(sample);
    };
    frame = requestAnimationFrame(sample);
    return () => cancelAnimationFrame(frame);
  }, [opening, available, visible]);
  return { ref, visible: opening.key === key && visible === opening,
    loading: opening.key === key && visible !== opening && loadingOpening === opening && !available };
}

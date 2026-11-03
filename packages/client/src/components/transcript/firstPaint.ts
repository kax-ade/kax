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
    let previous: string | undefined;
    let frame = 0;
    const sample = () => {
      const viewport = ref.current?.querySelector<HTMLElement>("[data-transcript-viewport]") ?? ref.current;
      const box = viewport?.getBoundingClientRect();
      let hidden = false;
      if (box?.width === 0 || box?.height === 0) {
        for (let parent: HTMLElement | null = viewport; parent; parent = parent.parentElement) {
          if (getComputedStyle(parent).display === "none") { hidden = true; break; }
        }
      }
      if (!box || hidden) {
        previous = undefined;
        frame = requestAnimationFrame(sample);
        return;
      }
      const layout = box ? [box.x, box.y, box.width, box.height,
        viewport!.scrollHeight, viewport!.scrollWidth, viewport!.scrollTop].join(",") : "";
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

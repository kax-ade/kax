import { useEffect, useState } from "react";
import { VIEWPORT_ATTR } from "./useAnchoredToggle.js";

/**
 * How many pixels the transcript's vertical scrollbar takes from its scroll box, kept current.
 *
 * **Why the composer's dock needs this (#1085).** The dock and the transcript's scroll box centre
 * the same column with the same `chat-column` padding, but a *classic* scrollbar - Windows' WebView2,
 * Linux's WebKitGTK - is drawn inside the scroll box and comes out of its content width, so the text
 * column ends one scrollbar short of where the dock's does. Measured with real scrollbars on: column
 * right edge 995px, composer card 1006px. An overlay scrollbar (macOS, and headless Chromium, which
 * hides scrollbars) takes nothing and this reads `0`.
 *
 * Measured rather than reserved with `scrollbar-gutter` on the dock: a gutter only exists on a
 * scroll container, and making the dock one would clip the `@` and `/` menus, which are positioned
 * above the composer and outside the dock's box. And measured rather than assumed, because the bar is
 * only there while the transcript overflows - a short conversation has none.
 *
 * A `ResizeObserver` on the scroll box sees the bar arrive and leave: either changes its content
 * box. `offsetWidth - clientWidth` is the bar plus the vertical borders, and the scroll box has none.
 */
export function useTranscriptGutter(panel: HTMLElement | null): number {
  const [gutter, setGutter] = useState(0);
  useEffect(() => {
    const viewport = panel?.querySelector<HTMLElement>(`[${VIEWPORT_ATTR}]`);
    if (!viewport || typeof ResizeObserver === "undefined") {
      setGutter(0);
      return undefined;
    }
    const measure = (): void => setGutter(Math.max(0, viewport.offsetWidth - viewport.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [panel]);
  return gutter;
}

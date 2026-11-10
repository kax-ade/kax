import { useLayoutEffect, useRef } from "react";
import { setTrafficLightInset, useWindowChrome } from "../../platform/windowChrome.js";
import { WindowControls } from "./WindowControls.js";

/** Room kept for macOS's three traffic lights: 12px either side of the 54px they occupy. */
export const TRAFFIC_LIGHTS_WIDTH = 78;
const TRAFFIC_LIGHTS_INSET = 12;

/**
 * The left end of whichever row hosts the left window controls (frameless design, 2026-10-27, §4).
 *
 * On Linux with a left-hand layout that is the drawn buttons. On macOS it is an empty box the real
 * traffic lights are moved onto: after every render the box is measured and, if it is on screen and
 * has moved, the host is told where to put them (`set_traffic_light_inset`). It renders inside the
 * macOS title bar or setup toolbar. On other platforms it renders in the sidebar's head row while
 * the chat list is shown and in the editor column's left layer while it is hidden. In fullscreen
 * macOS hides the buttons itself, so the box collapses to nothing.
 */
export function LeftControlsHost({ inset = TRAFFIC_LIGHTS_INSET }: { inset?: number }) {
  const chrome = useWindowChrome();
  const box = useRef<HTMLDivElement>(null);
  const sent = useRef<string>("");

  useLayoutEffect(() => {
    if (!chrome.native || chrome.fullscreen) return;
    const send = () => {
      const element = box.current;
      if (!element) return;
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const x = Math.round(rect.left + inset);
      const y = Math.round(rect.top + rect.height / 2);
      const key = `${x},${y}`;
      if (key === sent.current) return;
      sent.current = key;
      setTrafficLightInset(x, y);
    };
    send();
    // The row moves without this component re-rendering when a column beside it resizes.
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(send);
    if (box.current?.parentElement) observer?.observe(box.current.parentElement);
    window.addEventListener("resize", send);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", send);
    };
  });

  if (!chrome.active || chrome.left.length === 0) return null;
  if (!chrome.native) return <WindowControls side="left" />;
  return (
    <div
      ref={box}
      data-traffic-lights
      aria-hidden
      className="h-full shrink-0"
      style={{ width: chrome.fullscreen ? 0 : TRAFFIC_LIGHTS_WIDTH + 2 * (inset - TRAFFIC_LIGHTS_INSET) }}
    />
  );
}

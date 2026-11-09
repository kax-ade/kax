import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { useSessionState } from "../../react/context.js";
import { useWindowChrome } from "../../platform/windowChrome.js";
import { TAB_HEIGHT } from "../../workbench/chrome.js";
import { clearSlots, ensureSlots, pickHosts, watchStrips } from "../../workbench/windowChromeSlots.js";
import { ChatListToggle } from "./ChatListToggle.js";
import { LeftControlsHost } from "./LeftControlsHost.js";
import { WindowControls } from "./WindowControls.js";

/**
 * The window's top edge over the editor column (frameless design, 2026-10-27, §4 and §6.1).
 *
 * Two layers pinned to the column's top corners, above everything the column holds:
 *
 * - **Left**, while the chat list is hidden outside macOS: drawn left window controls (when present)
 *   and the sidebar toggle. On macOS these live in the window title bar. The layer is
 *   "left of the session title" in buddy mode and "left of the first tab" in workbench mode,
 *   because the column's top-left corner *is* the leftmost group's strip start.
 * - **Right**, in a frameless window with right-hand buttons: minimize / maximize / close. The
 *   column's top-right corner is the top-right group's strip end whatever the split.
 *
 * Layers rather than nodes inside VS Code's strips because the column also holds things that cover
 * the strips - a workspace page, the engine notices - and window controls that vanish under the
 * Settings page are not window controls. The strips (and the page header) make room instead: the
 * layers measure themselves into `--cadre-chrome-left` / `--cadre-chrome-right` on the column, and
 * `workbench/windowChromeSlots.ts` puts boxes of those widths where they would otherwise cover
 * something, together with the drag spacers.
 */
export function EditorChromeLayers({ column }: { column: RefObject<HTMLElement | null> }) {
  const chrome = useWindowChrome();
  const listHidden = useSessionState((s) => s.sessionSidebarHidden);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const showLeft = listHidden && !chrome.native;
  const showRight = chrome.active && !chrome.native && chrome.right.length > 0;

  /*
    Each layer's width, as a variable the reserving boxes read. Found through the layer's own parent
    rather than `column`: a child's layout effect runs before its parent's ref is attached, so on
    the first commit `column.current` is still null here.
  */
  useLayoutEffect(() => {
    const host = (left.current ?? right.current)?.parentElement;
    if (!host) return;
    const measure = () => {
      host.style.setProperty("--cadre-chrome-left", `${left.current?.offsetWidth ?? 0}px`);
      host.style.setProperty("--cadre-chrome-right", `${right.current?.offsetWidth ?? 0}px`);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    if (left.current) observer?.observe(left.current);
    if (right.current) observer?.observe(right.current);
    return () => {
      observer?.disconnect();
      host.style.removeProperty("--cadre-chrome-left");
      host.style.removeProperty("--cadre-chrome-right");
    };
  }, [showLeft, showRight]);

  // The strips' share: reserving boxes and drag spacers, kept in step with the layout.
  useEffect(() => {
    // The column, not `.part.editor`: the workbench attaches its parts after this first runs.
    const host = column.current;
    if (!host) return;
    const sync = () => {
      const groups = [...host.querySelectorAll<HTMLElement>(".part.editor .editor-group-container")].map((el) => ({
        el,
        rect: el.getBoundingClientRect(),
      }));
      const hosts = pickHosts(groups);
      for (const { el } of groups) {
        const top = hosts.top.includes(el);
        ensureSlots(el, {
          lead: showLeft && el === hosts.leftmost,
          spacer: top && chrome.active,
          controls: showRight && el === hosts.topRight,
        });
      }
    };
    const stop = watchStrips(host, sync);
    return () => {
      stop();
      clearSlots(host);
    };
  }, [column, showLeft, showRight, chrome.active]);

  return (
    <>
      {showLeft ? (
        <div
          ref={left}
          data-chrome-layer="left"
          className="absolute left-0 top-0 z-20 flex items-center gap-1 pr-1"
          style={{ height: TAB_HEIGHT }}
        >
          <LeftControlsHost />
          <ChatListToggle placement="strip" className={chrome.left.length > 0 && !chrome.native ? "" : "ml-2"} />
        </div>
      ) : null}
      {showRight ? (
        <div ref={right} data-chrome-layer="right" className="absolute right-0 top-0 z-20 flex" style={{ height: TAB_HEIGHT }}>
          <WindowControls side="right" />
        </div>
      ) : null}
    </>
  );
}

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import {
  clampSessionSidebarWidth,
  SESSION_SIDEBAR_DEFAULT_WIDTH,
  SESSION_SIDEBAR_MAX_WIDTH,
  SESSION_SIDEBAR_MIN_WIDTH,
} from "../store/sessionSidebar.js";

/** One arrow press on the focused edge, and with Shift held. */
const KEY_STEP_PX = 16;
const KEY_STEP_LARGE_PX = 64;

/**
 * What the shell row keeps for everything but this column: the rail (60px), the row's two 6px gaps,
 * and the narrowest chat worth having. A stored width is the width a person *wants*; on a window too
 * small to give it, this is what the column yields, so the chat and the drag edge stay on screen.
 */
const RESERVED_FOR_REST_PX = 60 + 2 * 6 + 360;

/**
 * The session column: a card of the stored width, an edge that drags it, and nothing at all while
 * the column is hidden.
 *
 * **Hidden is `display: none`, never an unmount.** The VS Code sidebar part lives inside, and an
 * unmount detaches it - every view in it rebuilt on the way back, the scroll position gone. A slot
 * under `display: none` is the case `workbench/host.ts`'s host observer exists for: the editor part
 * beside it changes size on both transitions, which re-lays-out every part, this one included.
 *
 * **The drag is held locally and stored once, on release.** `saveSettings` rewrites the whole
 * settings document - on desktop, a file under `~/.cadre/gui` - so storing on every pointer move
 * would be a disk write per frame. Nothing else reads the width mid-drag.
 *
 * The edge sits in the 6px gap to the column's right, overlapping a pixel either side so it is not a
 * target narrower than the gap you can see. It is a sibling of the card rather than inside it,
 * because the card is `overflow: hidden` (its radius clips the part) and would clip the edge too.
 */
export function SessionSidebarFrame({ children }: { children: ReactNode }) {
  const t = useT();
  const storedWidth = useSessionState((s) => s.sessionSidebarWidth);
  const hidden = useSessionState((s) => s.sessionSidebarHidden);
  const setStoredWidth = useSessionState((s) => s.setSessionSidebarWidth);
  const [dragWidth, setDragWidth] = useState<number>();
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    lastWidth: number;
    restoreCursor: string;
  }>(undefined);
  const frame = useRef<HTMLDivElement>(null);
  const width = dragWidth ?? storedWidth;
  /*
    The width actually on screen, which a small window holds under `width` through the frame's
    max-width. It is what the separator announces: a screen reader told 560 while 368 is drawn has
    been told something false. Measured rather than computed, because the cap depends on the row's
    width, which only layout knows.
  */
  const [drawn, setDrawn] = useState<number>();
  useEffect(() => {
    const element = frame.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      // Zero while hidden: keep the last real width rather than announce a collapsed column.
      if (element.offsetWidth > 0) setDrawn(element.offsetWidth);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Unmounted mid-drag: the release never arrives here, so the body would keep the drag's cursor.
  useEffect(() => () => {
    if (drag.current) document.body.style.cursor = drag.current.restoreCursor;
  }, []);

  /** The width actually drawn, which a small window holds under the stored one. */
  function drawnWidth(): number {
    return frame.current?.offsetWidth || width;
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    // One drag at a time: a second finger or pen would otherwise take over the origin and the cursor.
    if (e.button !== 0 || drag.current) return;
    // No text selection sweeping across the chat while the edge moves. That also cancels the focus a
    // press would give, so it is given here: a click on the edge leaves the arrow keys working.
    e.preventDefault();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    /*
      On the body as well as the edge: WebKit, which the macOS shell renders with, does not keep a
      captured pointer's cursor once it leaves the capturing element, so without this the cursor
      flips back to an arrow the moment the drag outruns the 8px edge.
    */
    // From the width on screen, not the stored one, or a window holding the column under it would
    // leave a stretch of drag that moved nothing.
    const start = drawnWidth();
    drag.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startWidth: start,
      lastWidth: start,
      restoreCursor: document.body.style.cursor,
    };
    document.body.style.cursor = "col-resize";
    setDragWidth(start);
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    // Only the pointer that started the drag moves it. A second finger or pen on the edge sends its
    // own move, up and cancel events here as well, and the first drag must not answer to them.
    if (!current || e.pointerId !== current.pointerId) return;
    current.lastWidth = clampSessionSidebarWidth(current.startWidth + e.clientX - current.startX);
    setDragWidth(current.lastWidth);
  }

  /**
   * Release, cancel and a lost capture all land here; only the first of them does anything. Stores
   * the width last drawn rather than reading the event, whose coordinates a cancel does not promise.
   */
  function endDrag(e: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || e.pointerId !== current.pointerId) return;
    drag.current = undefined;
    document.body.style.cursor = current.restoreCursor;
    setDragWidth(undefined);
    setStoredWidth(current.lastWidth);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? KEY_STEP_LARGE_PX : KEY_STEP_PX;
    let next: number | undefined;
    if (e.key === "ArrowLeft") next = drawnWidth() - step;
    else if (e.key === "ArrowRight") next = drawnWidth() + step;
    else if (e.key === "Home") next = SESSION_SIDEBAR_MIN_WIDTH;
    else if (e.key === "End") next = SESSION_SIDEBAR_MAX_WIDTH;
    if (next === undefined) return;
    e.preventDefault();
    setStoredWidth(next);
  }

  return (
    <div
      ref={frame}
      data-session-sidebar-frame
      className={cn("relative flex shrink-0", hidden && "hidden")}
      style={{ width, maxWidth: `calc(100% - ${RESERVED_FOR_REST_PX}px)` }}
    >
      {/*
        No ring, and by now nothing in the app has one. `--border` is held to a 3:1 floor by
        `theme/contrast.ts`, which in the light palettes makes it #8f8f94: readable as a 1px
        hairline, far too heavy drawn all the way round a full-height panel, where it read as a
        black box. Lightening the token would have traded one component's problem for every
        other component's affordance, so the components stop using it instead and separate the
        way the reference does, by fill: `bg-card` against the shell's `bg-background`, with the
        6px gap and the radius doing the rest.
      */}
      <div data-session-sidebar className="surface-pop flex w-full min-w-0 flex-col overflow-hidden rounded-lg bg-card text-sm">
        {children}
      </div>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("project.sessionSidebar.resizeAria")}
        aria-valuemin={SESSION_SIDEBAR_MIN_WIDTH}
        aria-valuemax={SESSION_SIDEBAR_MAX_WIDTH}
        aria-valuenow={drawn !== undefined ? Math.min(drawn, width) : width}
        title={t("project.sessionSidebar.resizeTitle")}
        tabIndex={0}
        data-session-sidebar-resize
        data-dragging={dragWidth !== undefined ? "" : undefined}
        className="group absolute inset-y-0 -right-[7px] z-10 flex w-2 cursor-col-resize touch-none justify-center outline-none"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        onDoubleClick={() => setStoredWidth(SESSION_SIDEBAR_DEFAULT_WIDTH)}
        onKeyDown={onKeyDown}
      >
        {/* The line only shows while it means something: under the pointer, mid-drag, or focused. */}
        <span
          aria-hidden
          className="h-full w-0.5 rounded-full bg-transparent transition-colors group-hover:bg-primary-ink/60 group-focus-visible:bg-primary-ink group-data-[dragging]:bg-primary-ink"
        />
      </div>
    </div>
  );
}

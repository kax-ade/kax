import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSessionState } from "../../react/context.js";
import { cn } from "../../lib/utils.js";

/**
 * Where the workspace rail lives: pinned in its column, or auto-hidden behind the window's left edge
 * (frameless design, 2026-10-27, §6).
 *
 * **Auto-hidden, the rail takes no width.** A 6px hot zone runs down the window's left edge, and
 * the pointer reaching it slides the rail in as an *overlay*: translucent and blurred over the chat
 * list, so nothing reflows under the pointer. It goes again 300ms after the pointer leaves it,
 * unless something is holding it open - a menu or dialog opened from the rail ({@link useRailHold}),
 * or focus inside it.
 *
 * Both the zone and the overlay start at `top`, below the row that holds the window controls, so
 * reaching for the traffic lights never reveals the rail and the revealed rail never covers them.
 *
 * While hidden the overlay is `inert`: Tab cannot land on an invisible control. A keyboard user
 * reaches the rail through its chord, which pins it.
 */
export const RAIL_HIDE_DELAY_MS = 300;

interface RailHold {
  hold(): void;
  release(): void;
}
const RailHoldContext = createContext<RailHold | undefined>(undefined);

/**
 * Keep the revealed rail open while `held` is true - for a menu or dialog whose trigger is in the
 * rail, whose content Radix portals *out* of it, so the pointer moving onto it would otherwise read
 * as leaving the rail. A no-op wherever the rail is pinned.
 */
export function useRailHold(held: boolean): void {
  const context = useContext(RailHoldContext);
  useEffect(() => {
    if (!held || !context) return;
    context.hold();
    return () => context.release();
  }, [held, context]);
}

export function RailHost({ top, pinnedTopOffset = 0, children }: { top: number; pinnedTopOffset?: number; children: ReactNode }) {
  const autoHide = useSessionState((s) => s.workspaceRailAutoHide);
  if (!autoHide) {
    return (
      <div
        data-rail-host="pinned"
        className="relative z-30 flex shrink-0"
        style={pinnedTopOffset > 0 ? { marginTop: pinnedTopOffset } : undefined}
      >
        {children}
      </div>
    );
  }
  return <RailOverlay top={top}>{children}</RailOverlay>;
}

function RailOverlay({ top, children }: { top: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const holds = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const overlay = useRef<HTMLDivElement>(null);

  const cancelHide = useCallback(() => clearTimeout(timer.current), []);
  const focusInside = () => overlay.current?.contains(document.activeElement) === true;
  const hideSoon = useCallback(() => {
    cancelHide();
    timer.current = setTimeout(() => {
      if (holds.current > 0 || overlay.current?.contains(document.activeElement)) return;
      setOpen(false);
    }, RAIL_HIDE_DELAY_MS);
  }, [cancelHide]);
  const reveal = useCallback(() => {
    cancelHide();
    setOpen(true);
  }, [cancelHide]);
  useEffect(() => cancelHide, [cancelHide]);

  const hold = useMemo<RailHold>(() => ({
    hold: () => {
      holds.current += 1;
      cancelHide();
    },
    release: () => {
      holds.current = Math.max(0, holds.current - 1);
      // The menu closed with the pointer somewhere else: go, after the usual grace.
      if (holds.current === 0 && !overlay.current?.matches(":hover")) hideSoon();
    },
  }), [cancelHide, hideSoon]);

  // The window losing focus is the pointer leaving for another app, unless a menu is still up.
  useEffect(() => {
    if (!open) return;
    const onBlur = () => {
      // Not with focus inside: it would be left in a subtree about to go inert. The rail stays out
      // until the reader comes back and leaves it.
      if (holds.current === 0 && !overlay.current?.contains(document.activeElement)) setOpen(false);
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [open]);

  return (
    <RailHoldContext.Provider value={hold}>
      <div
        data-rail-hot-zone
        aria-hidden
        className="absolute bottom-0 left-0 z-30 w-1.5"
        style={{ top }}
        onPointerEnter={reveal}
        // Straight back into the window without crossing the rail: go, after the same grace.
        onPointerLeave={() => {
          if (holds.current === 0) hideSoon();
        }}
      />
      <div
        ref={overlay}
        data-rail-host="overlay"
        data-open={open ? "" : undefined}
        inert={!open}
        className={cn(
          "absolute bottom-1.5 left-1.5 z-30 flex overflow-hidden rounded-lg border border-white/40 bg-card/70 shadow-[4px_0_18px_rgb(0_0_0/0.18)] backdrop-blur-[8px]",
          "transition-transform duration-150 ease-out motion-reduce:transition-none",
          open ? "translate-x-0" : "translate-x-[calc(-100%-6px)]",
        )}
        style={{ top }}
        onPointerEnter={reveal}
        onPointerLeave={() => {
          if (holds.current === 0) hideSoon();
        }}
        onFocus={reveal}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) hideSoon();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || holds.current > 0) return;
          setOpen(false);
          if (focusInside()) document.querySelector<HTMLElement>(".part.editor textarea:not([disabled])")?.focus();
        }}
      >
        {children}
      </div>
    </RailHoldContext.Provider>
  );
}

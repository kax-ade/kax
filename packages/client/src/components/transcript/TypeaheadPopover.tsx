import { useLayoutEffect, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 4;
const MIN_SPACE_ABOVE = 140;
const MIN_CLAMP_HEIGHT = 48;

interface PopoverPlacement {
  style: CSSProperties;
}

function measurePlacement(
  anchor: HTMLElement | null,
  widthPx: number,
  maxHeightPx: number,
): PopoverPlacement {
  if (typeof window === "undefined" || anchor === null) {
    return { style: { position: "fixed", zIndex: 50 } };
  }
  const host = anchor.closest<HTMLElement>("[data-cadre-composer-root]") ?? anchor.parentElement;
  if (host === null) {
    return { style: { position: "fixed", zIndex: 50 } };
  }
  const rect = host.getBoundingClientRect();
  // In jsdom layout is unmeasured (all-zero rect); keep fixed positioning without clamping offscreen.
  if (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.bottom === 0) {
    return { style: { position: "fixed", zIndex: 50, maxHeight: maxHeightPx } };
  }

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const effectiveWidth = Math.min(widthPx, Math.max(160, vw - VIEWPORT_MARGIN * 2));
  // Align with the composer text inset (+8px from root border box), clamped inside the viewport.
  const desiredLeft = rect.left + VIEWPORT_MARGIN;
  const left = Math.max(VIEWPORT_MARGIN, Math.min(desiredLeft, vw - effectiveWidth - VIEWPORT_MARGIN));

  const spaceAbove = Math.max(0, Math.floor(rect.top - VIEWPORT_MARGIN - ANCHOR_GAP));
  const spaceBelow = Math.max(0, Math.floor(vh - rect.bottom - VIEWPORT_MARGIN - ANCHOR_GAP));
  const flipBelow = spaceAbove < MIN_SPACE_ABOVE && spaceBelow > spaceAbove;

  if (flipBelow) {
    const clampedHeight = Math.min(maxHeightPx, Math.max(Math.min(MIN_CLAMP_HEIGHT, spaceBelow), spaceBelow));
    return {
      style: {
        position: "fixed",
        left,
        top: Math.max(VIEWPORT_MARGIN, rect.bottom + ANCHOR_GAP),
        width: effectiveWidth,
        maxHeight: clampedHeight > 0 ? clampedHeight : Math.min(maxHeightPx, Math.max(MIN_CLAMP_HEIGHT, vh - VIEWPORT_MARGIN * 2)),
        zIndex: 50,
      },
    };
  }

  const clampedHeight = Math.min(maxHeightPx, Math.max(Math.min(MIN_CLAMP_HEIGHT, spaceAbove), spaceAbove));
  return {
    style: {
      position: "fixed",
      left,
      bottom: Math.max(VIEWPORT_MARGIN, vh - rect.top + ANCHOR_GAP),
      width: effectiveWidth,
      maxHeight: clampedHeight > 0 ? clampedHeight : Math.min(maxHeightPx, Math.max(MIN_CLAMP_HEIGHT, vh - VIEWPORT_MARGIN * 2)),
      zIndex: 50,
    },
  };
}

/**
 * Portalled, collision-aware wrapper for composer typeahead menus (`SlashCommandMenu` and
 * `InlineMentionMenu`, #998 §1). Escapes `overflow-y-auto` ancestors like `DraftPanel` without
 * stealing focus from the composer textarea.
 */
export function TypeaheadPopover({
  anchor,
  open,
  widthPx,
  maxHeightPx,
  children,
}: {
  anchor: RefObject<HTMLDivElement | null>;
  open: boolean;
  widthPx: number;
  maxHeightPx: number;
  children: (style: CSSProperties) => ReactNode;
}) {
  const [placement, setPlacement] = useState<PopoverPlacement>(() =>
    measurePlacement(anchor.current, widthPx, maxHeightPx),
  );

  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      setPlacement(measurePlacement(anchor.current, widthPx, maxHeightPx));
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    const host =
      anchor.current?.closest<HTMLElement>("[data-cadre-composer-root]") ?? anchor.current?.parentElement;
    let observer: ResizeObserver | undefined;
    if (host !== null && host !== undefined && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(update);
      observer.observe(host);
    }
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      observer?.disconnect();
    };
  }, [anchor, open, widthPx, maxHeightPx]);

  if (!open || typeof document === "undefined") return null;
  return createPortal(children(placement.style), document.body);
}

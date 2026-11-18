/**
 * Which mode a chat panel's Summary card is in, and whether it is open (#1031).
 *
 * # Width, measured on the panel
 *
 * A `ResizeObserver` on the panel itself, never the window: in buddy mode a 1600px window holds a
 * 700px chat beside the previewer, and in a split every pane is a fraction of it. The answer the
 * card needs is how much room *this* conversation has.
 *
 * # Multi-panel mode
 *
 * Counted, not inferred from the layout: every mounted chat panel registers its measured width in a
 * module-level registry, and a panel is in multi-panel mode when more than one of them is on screen
 * (width above zero — a tab in the background of an editor group is laid out at zero, or not at
 * all). Two wide panes side by side are therefore both narrow, which is the point: a card pinned
 * open in each would put the same chrome on screen twice.
 *
 * # What is remembered
 *
 * **Globally, one default per mode** (`SessionState.summaryCard`, persisted with the other
 * settings). Closing the card in wide mode makes "closed" the wide default; opening it in narrow
 * mode makes "open" the narrow one. A pane reads the default when it *enters* a mode and keeps its
 * own state from then on, so opening the popover in one pane of a split does not open it in the
 * other pane too — but the next chat opened, or this one after a reload, starts the way the reader
 * last left it.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useStoreApi } from "../../react/context.js";
import { summaryCardLayout, summaryCardMode, type SummaryCardLayout, type SummaryCardMode } from "./summaryModel.js";

// ---------------------------------------------------------------------------------------------
// The registry of visible chat panels
// ---------------------------------------------------------------------------------------------

const widths = new Map<symbol, number>();
const listeners = new Set<() => void>();
let visible = 0;

function publish(): void {
  let count = 0;
  for (const width of widths.values()) if (width > 0) count += 1;
  if (count === visible) return;
  visible = count;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** How many chat panels are on screen right now. Exported for tests. */
export function visibleChatPanels(): number {
  return visible;
}

/** Forget every panel. Tests only: the registry is module state and outlives a test's render. */
export function resetChatPanelRegistry(): void {
  widths.clear();
  publish();
}

/**
 * The element's width, kept current by a `ResizeObserver`, and registered as a visible chat panel.
 *
 * `0` until the first measurement, which is also what a panel that is not laid out reports.
 */
export function usePanelWidth(element: HTMLElement | null): number {
  const [width, setWidth] = useState(0);
  const [key] = useState(() => Symbol("chat-panel"));

  useEffect(() => {
    if (element === null) {
      setWidth(0);
      return undefined;
    }
    const measure = (next: number): void => {
      setWidth(next);
      widths.set(key, next);
      publish();
    };
    measure(element.getBoundingClientRect().width);
    // jsdom and very old webviews have no ResizeObserver: the first measurement stands.
    if (typeof ResizeObserver === "undefined") {
      return () => {
        widths.delete(key);
        publish();
      };
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) measure(entry.contentRect.width);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      widths.delete(key);
      publish();
    };
  }, [element, key]);

  return width;
}

/** The number of chat panels on screen, re-rendering when it changes. */
export function useVisibleChatPanels(): number {
  return useSyncExternalStore(subscribe, visibleChatPanels, visibleChatPanels);
}

// ---------------------------------------------------------------------------------------------
// The card's state
// ---------------------------------------------------------------------------------------------

export interface SummaryCardState {
  readonly mode: SummaryCardMode;
  readonly layout: SummaryCardLayout;
  readonly open: boolean;
  /** An explicit choice: sets this pane, and makes the choice the default for the mode. */
  setOpen(open: boolean): void;
  /**
   * Whether the card is opening because the reader just asked for it — consumed on read. The
   * popover moves focus into the card only then, not when a remembered default opened it.
   */
  takeFocusRequest(): boolean;
}

/**
 * `panel` is the chat panel's root element, from a callback ref; `null` while it is not mounted.
 */
export function useSummaryCard(panel: HTMLElement | null): SummaryCardState {
  const store = useStoreApi();
  const width = usePanelWidth(panel);
  const panels = useVisibleChatPanels();
  const mode = summaryCardMode(width, panels);
  /*
    This pane's own choice, tagged with the mode it was made in. A choice made in narrow mode says
    nothing about wide mode, so resizing across the breakpoint falls back to that mode's default
    rather than carrying a popover's state onto a pinned card.
  */
  const [local, setLocal] = useState<{ mode: SummaryCardMode; open: boolean } | undefined>(undefined);
  const focusRequest = useRef(false);
  /*
    Entering a mode starts from that mode's default, every time: a choice made the last time this
    pane was in it is superseded by whatever the reader has chosen since, here or in another pane.
    Reset during render (React's derived-state pattern) so no frame shows the stale choice. A focus
    request left over from the other mode goes too - it was for a card that is not the one opening.
  */
  const [modeSeen, setModeSeen] = useState(mode);
  if (modeSeen !== mode) {
    setModeSeen(mode);
    setLocal(undefined);
    focusRequest.current = false;
  }
  /*
    The default a pane takes when it enters a mode, snapshotted then: a choice made in *another*
    pane rewrites the stored default, and a pane that followed it live would open or close under a
    reader who did nothing.
  */
  const entered = useMemo(() => store.getState().summaryCard[mode], [mode, store]);
  const open = local !== undefined && local.mode === mode ? local.open : entered;

  const setOpen = useCallback(
    (next: boolean) => {
      // Only a popover takes focus when opened; a pinned card opens in place and leaves it be.
      focusRequest.current = next && mode === "narrow";
      setLocal({ mode, open: next });
      store.getState().setSummaryCardDefault(mode, next);
    },
    [mode, store],
  );

  const takeFocusRequest = useCallback(() => {
    const asked = focusRequest.current;
    focusRequest.current = false;
    return asked;
  }, []);

  return { mode, layout: summaryCardLayout(width, panels), open, setOpen, takeFocusRequest };
}

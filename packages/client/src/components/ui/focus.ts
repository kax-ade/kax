/**
 * Shared non-border focus and press feedback tokens.
 *
 * Interactive controls do not draw outlines or interactive borders on hover, click, or focus —
 * static borders (`border-border`, `border-input`, `border-divider`) stay as resting structure,
 * while hover, focus-visible, and active states communicate through subtle colour, background
 * tint, brightness, or typography shifts instead.
 *
 * The one deliberate exception is the composer card (`composer-chrome.ts`), which keeps its
 * firmer edge and inner bevel on `has-[textarea:focus]`.
 */
export const FOCUS_RING =
  "outline-none focus:outline-none focus-visible:outline-none focus-visible:brightness-95 dark:focus-visible:brightness-110 active:opacity-80";

/**
 * Non-border focus and press feedback for controls that receive programmatic focus (e.g.
 * `DialogClose`, lightbox actions, markdown mode switches).
 */
export const FOCUS_RING_ALWAYS =
  "outline-none focus:outline-none focus-visible:outline-none focus-visible:brightness-95 dark:focus-visible:brightness-110 active:opacity-80";

/** Bordered inputs and select triggers keep their resting border and tint their surface on focus-visible. */
export const FOCUS_RING_FIELD =
  "outline-none focus:outline-none focus-visible:outline-none focus-visible:bg-row-hover";
export const FOCUS_RING_FIELD_ALWAYS =
  "outline-none focus:outline-none focus-visible:outline-none focus-visible:bg-row-hover";

/**
 * Menu rows, listbox options, and compact interactive rows: no inset outline; subtle surface wash
 * and foreground highlight on focus-visible and deeper tint on press.
 */
export const FOCUS_RING_INSET =
  "outline-none focus:outline-none focus-visible:outline-none focus-visible:bg-row-hover focus-visible:text-foreground active:bg-row-selected";

/**
 * Full-width rows in scrolling lists (chat list, settings nav, tool rows) and focusable containers:
 * no outline, subtle surface wash and foreground highlight on keyboard focus.
 */
export const FOCUS_RING_ROW =
  "outline-none focus:outline-none focus-visible:outline-none focus-visible:bg-row-hover focus-visible:text-foreground";

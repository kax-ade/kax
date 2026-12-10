import { FOCUS_RING_ROW } from "./focus.js";

/**
 * A row in a settings rail: the app settings dialog, a project's settings, a machine's settings.
 *
 * All three rails are `bg-accent`, so the selected row is the *window* surface stepped out of it
 * and hover is a softer step towards that. One recipe, because the dialog had drawn its selection
 * as accent-on-accent while the other two stepped out to `bg-background`, so the same navigation
 * looked different depending on which settings you had opened.
 */
export const NAV_ROW = `w-full rounded-md py-1 pr-2 text-left text-xs ${FOCUS_RING_ROW}`;

/** The row's state: the selected page, or a hoverable sibling. */
export const navRowState = (here: boolean): string =>
  here
    ? "bg-background font-medium focus-visible:bg-background"
    : "hover:bg-background/60 focus-visible:bg-background/60 active:bg-background/80";

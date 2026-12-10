import { FOCUS_RING } from "./focus.js";
import { HIT_TARGET_24 } from "./hit-target.js";

/**
 * An icon button on a sidebar heading: the PROJECTS `+`, and a project heading's `+` and `...`.
 *
 * **One class string, because they are one kind of control.** The PROJECTS `+` used to be drawn by
 * VS Code -- a codicon in the pane's title bar, thinner, larger, pinned to the pane's far edge and
 * always on -- beside project headings whose own `+` was this: a 20px lucide glyph, revealed on
 * hover. Two `+`s a few pixels apart that looked like different controls read as two different
 * operations, which they were not meant to suggest. Sharing the string is what keeps a third from
 * drifting the same way.
 *
 * Revealing is separate ({@link HEADING_ACTION_REVEAL}) because one caller cannot always use it: the
 * PROJECTS `+` stays visible while there are no projects, since the empty-state sentence under it
 * tells a first-run reader to press it.
 */
export const HEADING_ACTION = `relative flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground active:bg-row-selected ${HIT_TARGET_24} ${FOCUS_RING}`;

/**
 * Hidden until the heading (`group`) is hovered or the control is focused, and always shown where
 * there is no hover to trigger (`any-pointer-coarse`). `focus:opacity-100` is what keeps it reachable
 * by keyboard.
 */
export const HEADING_ACTION_REVEAL = "opacity-0 focus:opacity-100 group-hover:opacity-100 any-pointer-coarse:opacity-100";

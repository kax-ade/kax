/**
 * The longest string a native `title=` tooltip is handed, in characters.
 *
 * A native tooltip has no max height: macOS draws the whole string, wrapped, in one box -- so a
 * session named with a whole pasted prompt became a panel taller than the window (#976). 200 is
 * roughly three lines of the platform tooltip, which is enough to recognise a title by, and the full
 * text stays where it can actually be read: the session header's title field.
 */
export const TOOLTIP_MAX_CHARS = 200;

/**
 * `text`, cut to {@link TOOLTIP_MAX_CHARS} with an ellipsis when it is longer.
 *
 * For native `title=` attributes and VS Code editor titles that may carry a session title or a
 * prompt. Short strings come back untouched, so a tooltip that was fine stays byte-identical.
 * Whitespace runs are collapsed first because a prompt can carry newlines, and a native tooltip
 * honours them -- a 200-character string of blank lines is as tall as the bug it replaces.
 *
 * Cuts on code points, not UTF-16 units, so an emoji at the boundary is not split into a lone
 * surrogate that renders as a replacement box.
 */
export function truncateForTooltip(text: string, max: number = TOOLTIP_MAX_CHARS): string {
  // Below one there is no room for even the ellipsis, and `slice(0, max - 1)` would count from the end.
  max = Math.max(1, Math.floor(max));
  const flat = text.length > max || /\s{2,}|[\n\r\t]/.test(text) ? text.replace(/\s+/g, " ").trim() : text;
  const points = Array.from(flat);
  if (points.length <= max) return flat;
  return `${points.slice(0, max - 1).join("").trimEnd()}…`;
}

/**
 * `Verbosity.LONG` from `vs/workbench/common/editor`, as a literal.
 *
 * Importing the enum would pull the workbench module into every caller of this file, which is why the
 * editor inputs load `@codingame/monaco-vscode-api` lazily in the first place. The test pins the
 * number to the enum so the two cannot drift apart.
 */
export const VERBOSITY_LONG = 2;

/**
 * What an editor input's `getTitle`/`getDescription` should answer for a session-derived `full` text.
 *
 * Only `LONG` is cut: that is what the tab strip's hover reads (`getHoverTitle` asks for
 * `getTitle(Verbosity.LONG)`), and it is the one drawn as a tooltip. `SHORT` feeds the tab's
 * accessible name and `MEDIUM` the window title, and truncating those would take the name away from
 * a screen reader to fix a problem only a pointer has.
 */
export function editorTitle(full: string, verbosity: number | undefined): string {
  return verbosity === VERBOSITY_LONG ? truncateForTooltip(full) : full;
}

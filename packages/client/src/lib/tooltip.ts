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
  const flat = text.length > max || /\s{2,}|[\n\r\t]/.test(text) ? text.replace(/\s+/g, " ").trim() : text;
  const points = Array.from(flat);
  if (points.length <= max) return flat;
  return `${points.slice(0, max - 1).join("").trimEnd()}…`;
}

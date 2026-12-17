/** Longer than a sentence and shorter than a paragraph. Queued text is a person's, so it needs a ceiling. */
const PREVIEW_LIMIT = 140;

/**
 * `limit` characters at most, ending in an ellipsis when something was cut.
 *
 * Counted in **code points**, matching `activity.ts`'s `clip` and for the same measured reason: a
 * `slice` at a fixed index can land between the halves of a surrogate pair and render as `�`, and
 * emoji in a typed message are routine rather than hostile.
 */
export function queuePreview(text: string, limit = PREVIEW_LIMIT): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= limit) return collapsed;
  const points = Array.from(collapsed);
  if (points.length <= limit) return collapsed;
  return `${points.slice(0, limit - 1).join("")}…`;
}

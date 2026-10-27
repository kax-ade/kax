/**
 * The tooltip a control shows, read off its `<Tooltip>` anchor rather than by hovering: what the
 * `title` attribute used to be for, before icon buttons moved to the app's own tooltip (frameless
 * design, 2026-10-27, §7). Null when the control has no tooltip.
 */
export function tooltipLabel(element: Element): string | null {
  return element.closest("[data-tooltip-anchor]")?.getAttribute("data-tooltip-label") ?? null;
}

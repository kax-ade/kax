/**
 * A 24x24 pointer target around a glyph that keeps its own size.
 *
 * The chat list's machine header carries three icon buttons side by side - the fold chevron, the
 * settings gear and the spawn `+` - and each was sized by its own padding: `p-0.5` around a 12px
 * glyph is a **16x16** target, and the `+`'s explicit `h-5 w-5` is 20x20. Common guidance puts the
 * floor near 24x24, and because these sit adjacent the real failure was never "the pointer misses"
 * but "the pointer hits the *neighbour*": between two 16px controls with a 6px gap there is dead
 * space on either side of the boundary, and a slip of three pixels lands on the wrong one.
 *
 * ## Why a pseudo-element rather than more padding
 *
 * `ChatList`'s own doc explains the list is deliberately one line with no path, "which doubles how
 * many conversations the sidebar shows without scrolling". Padding four more pixels onto the
 * controls grows the header row that contains them, so the fix for the target would have paid for
 * itself out of the density. An **absolutely positioned `::before`** contributes nothing to layout:
 * the button keeps its 16px box, the row keeps its height, and the area that answers a click is the
 * 24px square centred on it. Clicks on a pseudo-element are dispatched at its originating element,
 * so no handler changes.
 *
 * Centred by `left/top: 50%` and a -12px margin rather than by growing from an edge, so the square
 * is 24x24 **whatever the control's own box is** - which is the property that makes one constant
 * serve a 16px gear, a 20px `+` and a 20px menu trigger. That is also why this is a shared constant and
 * not three `className` edits: `MachineSection` composes the header from three separate modules
 * (`MachineSettingsButton`, its own disclosure button, and whatever the caller passes as `addSlot`),
 * so three copies of the geometry is three places for the next control to be added inconsistently.
 *
 * ## The 24px squares tile rather than overlap
 *
 * Worth stating because an expanded target that swallows its neighbour's would make the reported
 * defect *worse*. The header's `gap-1.5` is 6px, so the gear's centre and the `+`'s centre are
 * 8 + 6 + 10 = **24px** apart: the two squares meet exactly at the midpoint of the gap and neither
 * reaches into the other. The chevron's square ends 4px into the 6px gap before the status dot,
 * which is not a control at all. `e2e/hit-targets.spec.ts` measures both claims in a real browser
 * rather than leaving them as arithmetic in a comment.
 *
 * ## Vertically it stays inside the row
 *
 * The header's `py-1` is 4px and its content box is 20px tall (the `+` is the tallest item), and
 * `items-center` centres every control in that box - so whatever a control's own height, its square
 * is centred 14px below the header's top edge and spans 2..26 of the header's 28. Two pixels of
 * margin at each end, inside the row rather than over the session row above it. `hit-targets.spec.ts`
 * asserts the containment and the 28 rather than leaving either as arithmetic here.
 *
 * ## Two exports, because `position` is the one part that cannot be shared
 *
 * The square is placed against its control, so the control has to be the pseudo-element's containing
 * block. Most are in normal flow and need `relative` added; `ChatList`'s row-action trigger is
 * already `absolute` over the row, and handing it `relative` as well would be a **silent** layout
 * break - both are declarations of `position`, `tailwind-merge` is not in play on a template-literal
 * `className`, and Tailwind emits `.relative` after `.absolute`, so `relative` would win and the
 * trigger would leave its corner and rejoin the row's flow. Hence a positioned variant rather than a
 * comment asking the next author to remember.
 */
const HIT_TARGET_BOX =
  "before:absolute before:left-1/2 before:top-1/2 before:-ml-3 before:-mt-3 before:h-6 before:w-6 before:content-['']";

/** For a control laid out in normal flow: the square, plus the containing block it is placed in. */
export const HIT_TARGET_24 = `relative ${HIT_TARGET_BOX}`;

/**
 * For a control that already carries `absolute` or `fixed`, which is a containing block already.
 *
 * Same square, minus the `relative` that would override the placement the caller depends on.
 */
export const HIT_TARGET_24_POSITIONED = HIT_TARGET_BOX;

/**
 * The one focus indicator, so there is exactly one thing to keep visible.
 *
 * Every control in this app used to set `focus-visible:outline-none` and replace the browser's ring
 * with `ring-ring`, i.e. with `--ring`, i.e. with the palette's accent - unmeasured. A palette whose
 * accent sits near its background therefore removed focus indication *app-wide*, and there was no
 * fallback left because the UA outline had been switched off. See `theme/contrast.ts`.
 *
 * Two properties this expression has, and both matter:
 *
 * - **It is an `outline`, not a `box-shadow` ring.** Tailwind's `ring-*` is a shadow, so it does not
 *   survive forced-colors mode and it is painted inside the element's own stacking contribution
 *   rather than as a focus ring. An outline can still be clipped by an *ancestor* with
 *   `overflow: hidden`, which is why the menu variant below draws inside the row instead of outside.
 * - **Every part has a fallback.** `--ring` is defined in `styles.css` for both modes, but a `var()`
 *   that resolves to nothing makes the whole `outline` shorthand invalid at computed-value time -
 *   which un-sets `outline-style` as well, i.e. no ring at all. `currentColor` is never wrong enough
 *   to be invisible on text the user is looking at.
 * - **`outline-style` comes from the palette**, defaulting to `solid`. `theme/resolve.ts` sets
 *   `--ring-style: auto` when no colour of the palette can be shown to be visible against its own
 *   surfaces, and `auto` is the user agent's own two-tone ring - the fallback that is actually
 *   guaranteed to be seen. The `solid` default in the `var()` covers the case where no theme has
 *   been applied to the root yet (bare component mounts, first paint before the bootstrap), where
 *   the stylesheet's own `--ring` is the one being drawn.
 *
 * The offset puts the ring *outside* the control, on the surface `theme/contrast.ts` measured it
 * against, rather than on the control's own fill.
 */
export const FOCUS_RING =
  "focus-visible:[outline:1px_var(--ring-style,solid)_var(--ring,currentColor)] focus-visible:[outline-offset:1px]";

/**
 * The same indicator for controls that must react to plain `:focus`.
 *
 * Radix's `SelectTrigger` and `DialogClose` move focus programmatically (a closing menu returns it,
 * a dialog takes it), which does not always set `:focus-visible` - so those two, and the composer,
 * would show nothing at the moment they are handed focus.
 */
export const FOCUS_RING_ALWAYS = "focus:[outline:1px_var(--ring-style,solid)_var(--ring,currentColor)] focus:[outline-offset:1px]";

/** Bordered fields paint focus on their existing edge instead of drawing a second frame. */
export const FOCUS_RING_FIELD = "focus-visible:[outline:1px_var(--ring-style,solid)_var(--ring,currentColor)] focus-visible:[outline-offset:-1px]";
export const FOCUS_RING_FIELD_ALWAYS = "focus:[outline:1px_var(--ring-style,solid)_var(--ring,currentColor)] focus:[outline-offset:-1px]";

/**
 * The same indicator, drawn *inside* the element - for rows in a menu or a listbox.
 *
 * Those carry `outline-none focus:bg-accent`, the shadcn/Radix default, and on a CADRE palette that
 * is **no indicator at all**: `theme/resolve.ts` gives `--accent` and `--popover` the same
 * `p.surface` value, so the highlighted row and the menu behind it are one colour in all three
 * built-in themes. The fill stays (it is right the moment a theme distinguishes them) and the ring
 * is what makes the keyboard position visible regardless.
 *
 * Inset because a menu clips its content: a ring 2px *outside* a full-width row is cut off by the
 * container's own `overflow-hidden`, which is how you get an indicator that is present in the
 * cascade and invisible on screen.
 */
export const FOCUS_RING_INSET = "focus:[outline:1px_var(--ring-style,solid)_var(--ring,currentColor)] focus:[outline-offset:-1px]";

/**
 * The inset ring for a **full-width row in a scrolling list**: the chat list's session and draft
 * rows. Inset for the reason {@link FOCUS_RING_INSET} gives - the list clips a ring drawn outside a
 * row that spans it - but on `:focus-visible`, because these are ordinary buttons the user clicks,
 * and a ring left on the row just clicked reads as a second selection beside the real one.
 */
export const FOCUS_RING_ROW =
  "focus-visible:[outline:1px_var(--ring-style,solid)_var(--ring,currentColor)] focus-visible:[outline-offset:-1px]";

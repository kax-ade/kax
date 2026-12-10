import { cn } from "../lib/utils.js";
import { FOCUS_RING } from "./ui/focus.js";

/**
 * The one composer shape, held in one place so the two composers cannot drift apart.
 *
 * CADRE has two places a person types a message: the new-chat card (`DraftPanel`) and a live
 * session's composer (`TranscriptComposer`). They are the same act from where the reader is sitting,
 * so they are the same object on screen -- **a single bordered card holding, top to bottom, the
 * attachment chips, the field, and one toolbar row** whose left end carries the controls that
 * describe the message (paperclip, model, and on the new-chat card the folder and worktree) and whose
 * right end carries Send.
 *
 * That shape is the new-chat card's, generalised. The live composer used to be three separate boxes
 * in a row -- a filled field, a paperclip beside it, a rectangular `Send` beside that -- with the
 * model pill stranded on a strip *underneath* the field and outside it. Nothing tied the strip to the
 * message it configured, and the two surfaces read as unrelated screens.
 *
 * # Why constants rather than components
 *
 * The two composers do not share a component and should not: one drives assistant-ui's
 * `ComposerPrimitive` against a live thread, the other a controlled `<textarea>` over store state
 * (see `DraftPanel` for why that split is load-bearing). What they can share is the chrome, which is
 * pure class strings -- so this module is the styling contract between them, and a change here moves
 * both.
 *
 * The duplication this replaces was not hypothetical: `DraftControls.TRIGGER` and
 * `ComposerModelPicker`'s trigger class were the same pill declared twice, each with a comment saying
 * it had to match the other.
 */

/**
 * The card: field, chips and toolbar as one block.
 *
 * # Focus is an edge that firms and a bevel that presses in
 *
 * The edge is `--input`, the token for the edge of a field, rather than `--border`: identical for a
 * palette without an `input` of its own, and for one with (Alaya Lab) `--border` is a hairline too
 * faint to mark a field once faded. "`--border`" below means that token.
 *
 * At rest the card is exactly what it was before anyone clicked it: the edge is `--border` faded
 * 45% towards `--card`, and there is no shadow at all. While the field has focus the edge is
 * `--border` carried 15% towards `--foreground` and a `box-shadow` arrives -- a 1px inset bevel
 * and a 3px drop. Nothing else moves -- same box, same radius, same fill -- so the card cannot
 * appear to change shape when the caret lands in it, which is what sank every earlier attempt here.
 *
 * **Both values are mixes, and that is the whole trick.** `--border` fading towards `--card` gets
 * fainter on a light theme and on a dark one; `--border` carried towards `--foreground` firms up on
 * both. A literal lighter or darker grey would do the right thing in one mode and the opposite in
 * the other, which this file got wrong once already.
 *
 * **15%, and the 30% it replaces is why the number is written down.** Carried that far the focused
 * edge read as a *frame* rather than as a state -- on a light palette `--foreground` is near-black,
 * so a third of it drew a hard dark rectangle round a field the reader had merely clicked into.
 * Half of that is still unmistakably a change and is no longer the loudest thing on the pane.
 *
 * Measured (edge : card, at rest -> focused) on the scenario palettes: dark 1.55 -> 4.11, light
 * 1.56 -> 3.83.
 *
 * **The bevel is two shadows, and the inset one is a mix for the same reason the edge is.** It is
 * `--foreground` at 8%: on a light theme that is a dark line under the top edge and the field reads
 * as pressed in, on a dark theme it is a pale one, which is the highlight a raised lip catches. A
 * literal black inset would simply disappear on dark. The drop shadow is the deliberate exception
 * and stays literal -- `#000` at 16% under the card -- because a cast shadow is the absence of
 * light and does not invert with the palette. Both percentages are small on purpose: this is meant
 * to be felt rather than noticed.
 *
 * `transition-[border-color,box-shadow]` rather than `transition-colors`, which does not cover
 * `box-shadow` and would have snapped the bevel in while the edge eased.
 *
 * **Neither half carries WCAG 2.4.13, and that is a deliberate accessibility trade.** The two numbers
 * above measure the focused edge against the fill beside it -- component *identification*, WCAG
 * 1.4.11 -- and the focused edge does clear 3:1 there. But an indicator that distinguishes
 * *focused from unfocused* is judged on the change between the two states, and because both edges
 * sit on the same side of the card's luminance that ratio is the quotient of the pair above:
 * **2.45:1 on light and 2.66:1 on dark**, against the 3:1 WCAG 2.4.13 asks for. No percentage
 * fixes it: `color-mix` off `--border` has no contrast floor at all. `theme/contrast.ts` guarantees
 * 3:1 for the *whole* token against its surface and says nothing about a 45% fade of it, so a user
 * palette -- or `styles.css`'s own first-paint default, where `--border` is two steps off `--card`
 * -- drives the pair to 1.06 -> 1.56, a state change of 1.47:1. Effectively no indicator,
 * reachable in product.
 *
 * A `--ring` outline on the card did carry that obligation, and was removed on 2026-09-02 by the
 * author's decision: the blue rectangle it draws is the thing this card was built to get rid of,
 * and raising one on every click was judged worse than the shortfall it covered. The edge and the
 * bevel are the affordance *and* the indicator now, and the bevel does not close the gap either --
 * 8% of `--foreground` under a 1px lip is not a measurable state change and was never meant to be.
 * What it does buy is that *something* provably arrives on focus, which `e2e/a11y.spec.ts` now
 * checks for this field in place of the 3:1 outline it asks of every other control on the board.
 * Should 2.4.13 be reopened, the shape to reach for is a
 * `--ring`-coloured *edge* at focus -- same box, same radius, no second rectangle -- because
 * `--ring` is the one token `theme/resolve.ts` has measured against its own surfaces.
 *
 * `e2e/composer-edge.spec.ts` measures both states on both composers, because the focused half is
 * an arbitrary value inside an arbitrary variant: if Tailwind ever stops emitting it the class
 * string still reads correct and focus silently does nothing.
 *
 * # Two things this is *not*, each rejected on sight before it
 *
 * A fill one step towards `--foreground`, and for a while no indicator at all.
 *
 * An accent `outline` was the third, and it has now been rejected twice on different grounds. The
 * first reason was wrong and is kept as such: it was dismissed as "a second rounded rectangle whose
 * corners are wider than the card's and visibly do not follow it", but an `outline` *does* follow
 * `border-radius` -- Chromium since 94, WebKit since 16.4 -- which is why every `rounded-full`
 * button in this app rings correctly through `FOCUS_RING`. It was reinstated on that correction,
 * then removed again for the reason that actually decides it: a correctly-drawn blue rectangle is
 * still a blue rectangle, and replacing one is why this card exists.
 *
 * # `cadre-composer-card` is not decoration
 *
 * The edge above is not the last word inside the desktop shell: VS Code's own stylesheet draws a blue
 * `outline` on any focused `textarea` or `button` under a workbench part, at a specificity that
 * outranks both `outline-none` and `FOCUS_RING` -- so focusing the field used to raise a blue
 * rectangle *beside* whatever this card was doing. `styles.css` un-applies it for this card, and this
 * class is the hook it selects on -- so removing the class puts that rectangle back.
 */
export const COMPOSER_CARD =
  "cadre-composer-card rounded-xl border transition-[border-color,box-shadow] duration-150 " +
  "border-[color-mix(in_srgb,var(--input)_45%,var(--card))] " +
  "has-[textarea:focus]:border-[color-mix(in_srgb,var(--input)_85%,var(--foreground))] " +
  "has-[textarea:focus]:shadow-[inset_0_1px_2px_color-mix(in_srgb,var(--foreground)_8%,transparent),0_1px_3px_color-mix(in_srgb,#000_16%,transparent)] " +
  "bg-card";

/**
 * The field inside the card: no fill and no ring of its own, because the card carries both.
 *
 * The bottom padding is small because the toolbar row supplies the rest of the gap; the two together
 * are what make the card look like one object rather than a textarea with something bolted under it.
 */
export const COMPOSER_FIELD =
  "w-full resize-none bg-transparent px-3 pb-1 pt-3 text-sm outline-none placeholder:text-muted-foreground disabled:opacity-60";

/**
 * The toolbar row along the bottom of the card.
 *
 * `flex-wrap`: the new-chat card puts five controls here, and a narrow pane must wrap them onto a
 * second line rather than squeeze the paths inside them until they are unreadable. `items-center`
 * because every control in the row is the same 7-unit pill height, Send included.
 */
export const COMPOSER_TOOLBAR = "flex flex-wrap items-center gap-1 px-2 pb-2";

/**
 * A dropdown in the toolbar row -- the model, and on the new-chat card the folder, provider and
 * worktree.
 *
 * **Not the field shape.** `SelectTrigger`'s own class is `h-9 w-full` with a fill, which is right for
 * a stacked form and wrong here: full-width rows of filled boxes under a text field *are* a form,
 * which is the reading this whole card exists to avoid. So these are chrome -- no border, no fill
 * until hovered or open, as wide as their content, and neutral in every state (new-chat design
 * 2026-08-21 D7: nothing here has gone wrong).
 *
 * `max-w` stops a deep path pushing the rest of the row off the card.
 */
export const COMPOSER_PILL = cn(
  "h-7 w-auto max-w-[16rem] gap-1 rounded-full px-2.5 text-xs shadow-none",
  "border-transparent bg-transparent hover:bg-accent hover:text-foreground active:bg-row-selected data-[popup-open]:bg-accent",
);

/** The leading icon inside a {@link COMPOSER_PILL}, sized and dimmed to match the label beside it. */
export const COMPOSER_PILL_ICON = "mr-1 h-3.5 w-3.5 shrink-0 opacity-70";

/**
 * An icon-only button in the toolbar row: the paperclip.
 *
 * Round rather than square so it belongs to the same family as Send at the other end of the row, and
 * ghost until hovered for the reason the pills are -- this row is chrome under a field.
 */
export const COMPOSER_ICON_BUTTON = cn(
  "flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors",
  "hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground active:bg-row-selected disabled:pointer-events-none disabled:opacity-40",
  FOCUS_RING,
);

/**
 * Send: a circular icon button at the right end of the toolbar row, and the only filled thing on the
 * card.
 *
 * **Not `hover:opacity-*` and not `bg-primary/90`.** Both are alpha fades, which composite the brand
 * colour towards the page behind it -- on a light palette that *lightens* the button under the
 * pointer and drops the label below the 4.5:1 body-text floor in the one state the reader is
 * certainly looking at it. `color-mix` towards black darkens in both modes and stays opaque.
 * `e2e/session-panel-a11y.spec.ts` hovers this button and measures what the browser actually paints,
 * so a reinstated fade fails rather than rotting quietly.
 */
export const COMPOSER_SEND = cn(
  "flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground",
  "hover:bg-[color-mix(in_srgb,var(--primary)_88%,#000)] disabled:opacity-40",
  FOCUS_RING,
);

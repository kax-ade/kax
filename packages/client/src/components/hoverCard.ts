/**
 * The controls on a row that a hover card must **not** open over.
 *
 * Both sidebar cards -- the session row's (`ChatList`) and the project heading's (`SessionGroup`) --
 * open when the pointer rests on their row, and both rows carry buttons: `+`, `...`, Pin, Archive.
 * Each of those buttons has its own tooltip, so a card opening while the pointer is on one put two
 * floating things over the same spot, the card covering the label that says what the button does.
 * The card is about the *row*; a pointer on a button is about the button.
 *
 * So a row's buttons are marked with {@link CARD_EXEMPT}, and the row's `pointerover` asks
 * {@link onCardExemptControl}: on a marked control the card closes and its pending open is
 * cancelled, anywhere else on the row it opens as before. `pointerover` rather than `pointerenter`
 * because it fires again as the pointer moves *between* the row's children, which `pointerenter`
 * on the row does not -- moving from the title onto the `+` never leaves the row.
 *
 * Keyboard focus is not affected: tabbing onto a row still opens its card, because a keyboard user
 * has no other way to reach it and there is no pointer for it to sit under.
 */
export const CARD_EXEMPT = { "data-card-exempt": "" } as const;

/** Whether `target` is, or is inside, a control marked {@link CARD_EXEMPT}. */
export function onCardExemptControl(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-card-exempt]") !== null;
}

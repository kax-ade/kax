/**
 * The workspace this name would duplicate, or `undefined` if the name is free.
 *
 * Matched on a *normalized* name - trimmed, inner runs of whitespace collapsed, lower-cased -
 * because the name is a label people read off a rail, and "Acme", "acme" and "Acme  " are the same
 * label to everyone but a string comparison. The workspace found is returned rather than a boolean
 * so the message can quote the existing spelling, which is the part that tells someone whether they
 * already made this or are about to collide with a colleague.
 *
 * **This is a client-side guard, not an invariant.** It can only see what this client knows:
 *
 * - While the server is not connected there is no roster (`undefined`), so nothing is refused. The
 *   pin fallback the rail uses carries ids, not names, so it cannot stand in here.
 * - Two people creating the same name at once both pass, because neither has the other's write yet.
 *
 * The relay is the only place that can actually make the name unique, and it does not enforce that
 * today. Until it does, this stops the case that actually happens - one person adding a workspace
 * they already have - and does not pretend to stop the rest.
 */
export function duplicateOf<T extends { name: string }>(
  name: string,
  roster: readonly T[] | undefined,
): T | undefined {
  const wanted = normalizeName(name);
  if (wanted === "" || !roster) return undefined;
  return roster.find((workspace) => normalizeName(workspace.name) === wanted);
}

/*
 * What the rail would show, reduced to what a reader could tell apart.
 *
 * NFC first, because the same letter has more than one spelling: `Café` typed on a Mac arrives
 * decomposed (`Cafe` + a combining acute) and matches nothing a Windows keyboard produced, though
 * the two are the same five glyphs on the rail. Then the characters with no glyph at all - a
 * zero-width space pasted in from a web page splits `Acme` into something that renders identically
 * and compares differently, which is the cheapest way there is to walk past this guard. Both found
 * in review.
 *
 * Not a security boundary and not trying to be one: a determined homoglyph (Cyrillic `Аcme`)
 * still passes, and only the relay can make a name actually unique. This is about the confusion an
 * ordinary paste produces by accident.
 */
export function normalizeName(name: string): string {
  return name
    .normalize("NFC")
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * Finding the `/…` somebody is in the middle of typing, and replacing it once they choose.
 *
 * The `/` half of what `mentionQuery.ts` is for `@`, and the two are deliberately separate modules
 * rather than one parameterised by a trigger character: the rules differ in every particular. A
 * mention may start anywhere after whitespace and its query may contain spaces, because display
 * names do. A command may start only at the very beginning of the draft and its name ends at the
 * first space, because everything after that is an argument.
 *
 * Everything here is in **UTF-16 code units**, matching `selectionStart`, `setSelectionRange` and
 * `String.prototype.slice`. Unlike a mention, a command never reaches the wire as a span, so there
 * is no second coordinate system to keep apart from this one.
 */

import type { SlashCommand } from "@cadre/protocol";
import type { TypeaheadEdit, TypeaheadRun } from "./composerTypeahead.js";

/**
 * The command being typed at `caret`, or `undefined`.
 *
 * **Offset 0 of the draft, not of the line.** Two rules fall out of that and both are load-bearing:
 *
 * - A path never opens the menu. `src/foo` and `packages/client` are typed constantly here, and a
 *   trigger that fired mid-word would put a menu under most messages.
 * - A command is the whole message or it is not a command. The parse at the send seam reads from
 *   the start of the text, so a menu that opened on line three would offer to complete something
 *   that could never be dispatched — the completion would be a lie about what pressing Enter does.
 *
 * The name ends at the **first whitespace**, newline included. After that the reader is writing an
 * argument and the menu has had its say; what the argument means is `slashCommands.ts`'s business.
 */
export function findSlashQuery(text: string, caret: number): TypeaheadRun | undefined {
  /*
    **The caret must be past the slash, not merely at or before it.**

    `caret === 0` is the caret sitting *in front of* `/go` — pressing Home, or clicking to the left
    of the slash. Accepting it opened the menu on a run the reader was not typing, and choosing a
    row then inserted in front of the existing text: `/go` became `/goal /go`. Worse, the send seam
    disagreed, because `parseSlashInput` reads the whole draft and would have found `/go` — a name
    nobody advertises — and forwarded it to the agent as text. A menu offering a completion that
    Enter would not perform is the one thing the two parsers exist to keep impossible.

    `findMentionQuery` never had the equivalent hole: it scans backwards from `caret - 1`, so a
    caret at 0 finds nothing. This is the `/` half being brought into line with it.
  */
  if (caret <= 0 || caret > text.length) return undefined;
  if (!text.startsWith("/")) return undefined;
  // Where the name ends — the first whitespace, or the end of the draft.
  const space = text.search(/\s/u);
  const end = space === -1 ? text.length : space;
  if (caret > end) return undefined;
  return { start: 0, query: text.slice(1, caret) };
}

/**
 * The commands worth offering for `query`, best first.
 *
 * Prefix matches before substring ones, so typing `/mo` reaches `model` rather than being outranked
 * by `compact`; each group keeps the caller's order, which is what puts CADRE's own commands above
 * the vendor's.
 *
 * **An empty result closes the menu**, which is the same signal `matchPeople` gives — so a reader
 * typing a command this session does not offer sees the menu go away rather than sit there empty,
 * and the text they typed travels to the vendor untouched.
 */
export function matchCommands(
  query: string,
  commands: readonly SlashCommand[],
): SlashCommand[] {
  const needle = query.toLowerCase();
  if (needle === "") return [...commands];
  const prefix: SlashCommand[] = [];
  const contains: SlashCommand[] = [];
  for (const command of commands) {
    const name = command.name.toLowerCase();
    if (name.startsWith(needle)) prefix.push(command);
    else if (name.includes(needle)) contains.push(command);
  }
  return [...prefix, ...contains];
}

/**
 * Swap the half-typed name for the chosen one, and leave the caret where an argument goes.
 *
 * A trailing space unless the text already continues with one, so `/loop` is immediately ready for
 * its interval and `/mo arg` does not become `/model  arg`. What follows the caret is kept: choosing
 * `model` from `/moxx` must not silently discard the `xx`.
 *
 * Note the caret when no space is added — it lands **before** the existing one, which is where the
 * name ends. Putting it after would drop the reader into the middle of an argument they have
 * already written.
 */
export function replaceSlashQuery(
  text: string,
  _run: TypeaheadRun,
  caret: number,
  name: string,
): TypeaheadEdit {
  const token = `/${name}`;
  const after = text.slice(caret);
  const needsSpace = after === "" || !/^\s/u.test(after);
  const inserted = needsSpace ? `${token} ` : token;
  return { text: `${inserted}${after}`, caret: inserted.length };
}

/**
 * Finding the `/…` somebody is in the middle of typing, and replacing it once they choose.
 *
 * The `/` half of what `mentionQuery.ts` is for `@`, and the two are deliberately separate modules
 * rather than one parameterised by a trigger character: the rules differ in every particular. A
 * mention may start anywhere after whitespace and its query may contain spaces, because display
 * names do. A command may start only at the very beginning of the draft and its name ends at the
 * first space, because everything after that is an argument.
 *
 * # Two stages
 *
 * The **name** stage is the run from the slash to the first whitespace. The **argument** stage is
 * the first word after it, and only for a command that has an argument grammar
 * (`COMMANDS_WITH_ARGUMENTS`): `/goal ` offers `pause resume clear`, `/loop ` its periods and the
 * same three, `/model ` the machine's roster. The second word is never a stage — `/goal ship it` is
 * free text after `ship`, `/loop 5m do x` is a prompt after `5m` — so a menu never sits over the
 * part of a command a person actually writes. See the 2026-09-08 slash-menu spec §5.
 *
 * Everything here is in **UTF-16 code units**, matching `selectionStart`, `setSelectionRange` and
 * `String.prototype.slice`. Unlike a mention, a command never reaches the wire as a span, so there
 * is no second coordinate system to keep apart from this one.
 */

import type { SlashCommand } from "@cadre/protocol";
import type { TypeaheadEdit, TypeaheadRun } from "./composerTypeahead.js";
import { ARGUMENT_WORDS, COMMANDS_WITH_ARGUMENTS, type CommandWithArguments } from "./slashCommands.js";

/** A row the `/` menu draws: a command by name, or one word a command's argument may be. */
export type SlashRow =
  | { kind: "command"; command: SlashCommand }
  | { kind: "argument"; value: string; label?: string };

/** What `/model` completes to — the machine's roster, id and label. */
export interface ModelChoice {
  id: string;
  label: string;
}

const takesArgument = (name: string): name is CommandWithArguments =>
  (COMMANDS_WITH_ARGUMENTS as readonly string[]).includes(name);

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
 * argument: the first word of it is the argument stage for a command that has one (see the module
 * header), and everything after that word is `slashCommands.ts`'s business.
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
  if (caret <= end) return { start: 0, query: text.slice(1, caret), stage: "name", command: undefined };

  // Past the name. A command with no argument grammar has no second stage at all.
  const name = text.slice(1, end);
  if (!takesArgument(name)) return undefined;
  // The first argument word: from the first non-space after the name to the next whitespace.
  const gap = text.slice(end).search(/\S/u);
  const argStart = gap === -1 ? text.length : end + gap;
  // On the same line only. The send seam would read a word on the next line as the argument, but a
  // menu that opened over line two is the thing the name stage's offset-0 rule exists to refuse.
  if (text.slice(end, argStart).includes("\n")) return undefined;
  // In the gap before the word there is nothing to complete yet — unless the gap runs to the end of
  // the text, where the caret *is* the start of the word about to be typed.
  if (caret < argStart) return undefined;
  const wordEnd = text.slice(argStart).search(/\s/u);
  const argEnd = wordEnd === -1 ? text.length : argStart + wordEnd;
  if (caret > argEnd) return undefined;
  return { start: argStart, query: text.slice(argStart, caret), stage: "argument", command: name };
}

/**
 * Prefix matches before substring ones, each group in the caller's order; case-insensitive. `text`
 * names every string an item may be found by — a model by its id or its label.
 */
function rank<T>(query: string, items: readonly T[], text: (item: T) => readonly string[]): T[] {
  const needle = query.toLowerCase();
  if (needle === "") return [...items];
  const prefix: T[] = [];
  const contains: T[] = [];
  for (const item of items) {
    const words = text(item).map((word) => word.toLowerCase());
    if (words.some((word) => word.startsWith(needle))) prefix.push(item);
    else if (words.some((word) => word.includes(needle))) contains.push(item);
  }
  return [...prefix, ...contains];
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
  return rank(query, commands, (command) => [command.name]);
}

/**
 * The rows for `run`: commands on the name stage, a command's argument words on the argument stage.
 *
 * `/model`'s words are the roster, matched on id **or** label so `opus` reaches `claude-opus-5`.
 * A vendor command has no argument stage here — its `argumentHint` is the vendor's grammar, shown
 * beside the name, and inventing rows for it would be a second reading of a string CADRE does not
 * own.
 */
export function matchSlashRows(
  query: string,
  commands: readonly SlashCommand[],
  run: TypeaheadRun,
  models: readonly ModelChoice[],
): SlashRow[] {
  if (run.stage !== "argument" || run.command === undefined) {
    return matchCommands(query, commands).map((command) => ({ kind: "command", command }));
  }
  if (run.command === "model") {
    return rank(query, models, (model) => [model.id, model.label])
      .map((model) => ({ kind: "argument", value: model.id, label: model.label }));
  }
  const words = takesArgument(run.command) ? ARGUMENT_WORDS[run.command] : [];
  return rank(query, words, (word) => [word]).map((value) => ({ kind: "argument", value }));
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

/**
 * Choose a row. A command completes the name ({@link replaceSlashQuery}); an argument swaps **the
 * whole word** the run sits in — `run.start` to the next whitespace — for the value, with the same
 * one-space rule, so `/loop 5m ` is ready for its prompt and `/loop 5 do it` becomes `/loop 5m do it`.
 *
 * The whole word, not just up to the caret, and that is where this differs from the name stage. A
 * name keeps what follows the caret because an argument may follow it (`/moxx` → `/model xx`); an
 * argument word is one token, and with the caret moved back inside `5m` the part after it is the
 * rest of the same word — keeping it produced `/loop 5mm do`. Raised by an independent review.
 */
export function replaceSlashRow(
  text: string,
  run: TypeaheadRun,
  caret: number,
  row: SlashRow,
): TypeaheadEdit {
  if (row.kind === "command") return replaceSlashQuery(text, run, caret, row.command.name);
  const before = text.slice(0, run.start);
  const rest = text.slice(caret).search(/\s/u);
  const wordEnd = rest === -1 ? text.length : caret + rest;
  const after = text.slice(wordEnd);
  const needsSpace = after === "" || !/^\s/u.test(after);
  const inserted = needsSpace ? `${row.value} ` : row.value;
  return { text: `${before}${inserted}${after}`, caret: before.length + inserted.length };
}

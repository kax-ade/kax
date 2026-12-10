/**
 * The query box: one text input, the chips it parses into, and completion under the caret.
 *
 * # Why the text is the state
 *
 * There is exactly one source of truth here - the string - and the chips are a *rendering* of it,
 * not a parallel model. That is deliberate. A chip row that held its own list would have to be
 * reconciled with the text on every keystroke, and the two would disagree the first time somebody
 * edited a token by hand, which is the commonest thing a person does with a query they can see.
 * Removing a chip therefore edits the string (`removeToken`), and the row re-derives.
 *
 * # The popup, and its two modes
 *
 * Discord's flow, copied: the caret lands in the box and the list of **search options** is already
 * there, so the grammar is discovered by looking rather than by knowing. One popup, two modes, and
 * which one is showing is a question about where the caret is:
 *
 * - **Options.** The caret is in ordinary text, so what is on offer is the list of *filters* -
 *   `from:`, `machine:`, `in:` - each with what it does beside it. The word under the caret filters
 *   the list by name (`fr|` offers `from:`), and a word that names no filter leaves the list whole
 *   rather than emptying it: somebody typing `deploy` is searching, not failing to complete, and a
 *   popup that vanished on the first real search term would take the grammar with it.
 * - **Values.** The caret is inside a token, so what is on offer is that filter's *values* -
 *   machines, conversations, senders, dates - and offered *including* when the value is still
 *   empty, because `machine:|` is precisely the moment a list of machines is useful.
 *
 * Enter is what leaves: it runs the search and closes the popup, which is the whole of the flow the
 * user asked for - type, narrow, Enter, results.
 *
 * Both modes render one `listbox` and share one highlight. That is not tidiness: `active` is an
 * index and the arrows walk it, so a second list would need a second index and a rule about which
 * one owns the keyboard. It is a `listbox` with `aria-activedescendant` rather than moving focus,
 * because focus must stay in the input - the user is still typing, and every arrow press that stole
 * focus would break the caret.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { SEARCH_HAS } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import {
  removeToken,
  replaceRange,
  parseQuery,
  tokenAtCaret,
  wordAtCaret,
  type QueryToken,
  type SearchRoster,
  type TokenKey,
  type UnresolvedToken,
} from "../../search/query.js";
import { Button } from "../ui/button.js";
import { describeTokenProblem } from "./tokenProblem.js";
import { EYEBROW } from "../ui/typography.js";
import { Input } from "../ui/input.js";
import { HIT_TARGET_24 } from "../ui/hit-target.js";
import { FOCUS_RING } from "../ui/focus.js";
import { X } from "lucide-react";
import { Tooltip } from "../ui/tooltip.js";

/** One completion offer. `insert` is what replaces the token's value; `label` is what the row reads. */
interface Suggestion {
  readonly insert: string;
  readonly label: string;
  readonly hint?: string;
}

/**
 * The filters the options popup offers, in the order the box is usually spoken in: who and where
 * before when.
 *
 * `session` is deliberately absent although the grammar accepts it. It is an alias of `in`, and two
 * rows doing the same thing is a list that asks the reader to choose between them.
 */
const FILTER_KEYS = ["from", "machine", "in", "has", "before", "after", "during", "kind"] as const;

/** One row of the popup, in whichever mode it is in. See the header for why they share a list. */
type Row =
  | ({ readonly kind: "value" } & Suggestion)
  | {
      readonly kind: "option";
      readonly key: TokenKey;
      /** What the row reads on the left: the filter as it is typed, colon and all. */
      readonly label: string;
      readonly hint: string;
    };

export interface SearchBarProps {
  value: string;
  onChange(next: string): void;
  onSubmit(): void;
  onCancel?(): void;
  /**
   * Empty the box *and* the answer under it. Falls back to `onChange("")` when absent.
   *
   * Separate from `onChange` because clearing is not an edit. An edit leaves the previous results
   * up on purpose - they belong to the last query the user actually ran, and taking them down on
   * every keystroke would make the panel flicker. Clearing has no last query left to belong to, so
   * `onChange("")` alone strands a result count, a facet rail and a coverage banner under an empty
   * box, all of them answering a question no longer on screen.
   */
  onClear?(): void;
  running: boolean;
  roster: SearchRoster;
  /** Tokens the planner could not use, so the bar can mark the offending chip. */
  unresolved: readonly UnresolvedToken[];
  /**
   * Bumped to ask for focus. Any change focuses the box and selects what is in it.
   *
   * A signal rather than a `focus()` handle because a mount is not what asks for the focus. Press
   * `Ctrl+Shift+F` while the search page is already open and nothing here remounts, so a one-off
   * focus hung on the mount would land only on the first press of the session. Selecting the
   * existing text is what makes a second press retype rather than append.
   */
  focusSignal?: number;
  /**
   * Bumped when a search runs, to put the popup away. Any change closes it.
   *
   * The panel owns this rather than the bar closing itself on submit, because Enter is not the only
   * way a search starts: an intent from `Ctrl+Shift+F`, a facet click and a recent-search pick all
   * call `run` without passing through this component at all. One of those - the scoped action -
   * arrives *with* a focus signal, so the box would take the keyboard, open its filter list on
   * focus, and hang it over the results the very same gesture had just asked for.
   *
   * A signal rather than reading `running`: that goes back to false when the fan-out ends, and an
   * effect keyed on a boolean cannot tell a search that just started from one that just finished.
   */
  dismissSignal?: number;
}

const AUTHORS = ["me", "agent", "tool", "system"];
const DATES = ["today", "yesterday", "7d", "24h", "30d"];

/**
 * What to offer for the token under the caret.
 *
 * Filtered by what is already typed, so the list narrows as you go rather than staying a wall.
 * Capped at eight rows: this is a completion list, not a browser, and a machine roster can be long.
 */
function suggestionsFor(token: QueryToken, roster: SearchRoster): Suggestion[] {
  const needle = token.value.toLowerCase();
  const match = (text: string) => text.toLowerCase().includes(needle);
  /*
   * An offer identical to what is already typed is not a completion, and dropping it is what keeps
   * the list from reopening over its own result the moment one is accepted. Only the *exact* value
   * goes: `machine:Studio` must still offer `Studio Two` when there is one.
   */
  const isTyped = (text: string) => text.toLowerCase() === needle;
  let all: Suggestion[];
  switch (token.key) {
    case "machine":
      all = roster.machines
        .map((machine) => ({
          insert: machine.name ?? machine.id,
          label: machine.name ?? machine.id,
          hint: machine.id,
        }))
        .filter((entry) => match(entry.label) || match(entry.hint));
      break;
    case "in":
    case "session":
      all = roster.sessions
        .map((session) => ({
          insert: session.name ?? session.id,
          label: session.name ?? session.id,
          hint: session.id,
        }))
        .filter((entry) => match(entry.label) || match(entry.hint));
      break;
    case "from":
      all = AUTHORS.filter(match).map((value) => ({ insert: value, label: value }));
      break;
    case "has":
      all = SEARCH_HAS.filter(match).map((value) => ({ insert: value, label: value }));
      break;
    case "after":
    case "before":
    case "during":
      all = DATES.filter(match).map((value) => ({ insert: value, label: value }));
      break;
    default:
      all = [];
  }
  return all.filter((entry) => !isTyped(entry.insert)).slice(0, 8);
}

/** A value with a space in it has to be quoted, or the next parse would split it into two terms. */
function insertion(key: string, value: string): string {
  return /\s/.test(value) ? `${key}:"${value}"` : `${key}:${value}`;
}

/**
 * What a chip *reads*, which is not always what the token says.
 *
 * A facet click writes an **id** rather than a name (see `SearchFacets`), because a name has to be
 * resolved against the live roster and that is precisely what fails for a conversation the roster no
 * longer carries. An id is unreadable, though, so a chip that showed one would turn "narrow to this
 * conversation" into a row of hex. The roster is consulted here for a display name and the raw value
 * is the fallback.
 *
 * Display only: the string in the box is still the id, it is the id that is searched, and editing
 * the text by hand still edits the id - there is no second model here, for the reason the header
 * gives.
 */
function chipLabel(chip: QueryToken, roster: SearchRoster): string {
  if (chip.key === "machine") {
    return roster.machines.find((machine) => machine.id === chip.value)?.name ?? chip.value;
  }
  if (chip.key === "in" || chip.key === "session") {
    return roster.sessions.find((session) => session.id === chip.value)?.name ?? chip.value;
  }
  return chip.value;
}

export function SearchBar({
  value,
  onChange,
  onSubmit,
  onCancel,
  onClear,
  running,
  roster,
  unresolved,
  focusSignal,
  dismissSignal,
}: SearchBarProps) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  /**
   * Where the user put the caret, or `undefined` when they have not put it anywhere yet.
   *
   * Not `0`, and the difference is the whole reason this is nullable. Completion is offered for the
   * token the caret is *in*, so a caret that defaults to the start of the string offers completions
   * for the first token of a query nobody has touched - which is exactly what a prefilled query is:
   * `Ctrl+Shift+F` with a remembered search, or the scoped action's `in:<session>`. The panel would
   * come up with a suggestion list already open under a box the user has not typed in.
   */
  const [caret, setCaret] = useState<number | undefined>(undefined);
  const [active, setActive] = useState(0);
  /**
   * Whether `active` is a row the *user* picked, rather than the default of zero.
   *
   * Enter must submit the sentence that is typed. `active` resets to 0 on every keystroke and
   * `suggestionsFor` drops the exact match, so with machines `Studio` and `Studio Two` a finished
   * `machine:Studio` leaves `Studio Two` sitting at row 0 - and an Enter that always deferred to the
   * highlighted row would silently search a machine the user never named. Only an explicit ArrowUp
   * or ArrowDown makes the highlight an instruction; typing takes it back, because the list under a
   * changed prefix is a different list.
   */
  const [navigated, setNavigated] = useState(false);
  /**
   * The box has the keyboard, which is what opens the popup at all.
   *
   * Discord's rule, and the reason it is focus rather than the caret: clicking into an empty box
   * has no token and no word under the caret, and that is exactly the moment the list of filters is
   * worth showing. Blur closes it, so a panel the user has clicked away from is not still holding a
   * popup open over its own results.
   */
  const [focused, setFocused] = useState(false);
  /**
   * The popup was sent away, by Escape or by a search that ran, and stays away until asked for.
   *
   * A flag rather than dropping the caret, which is how Escape used to close the list. Dropping the
   * caret is a lie about where the caret is - the box still has it - and the keyup of the very same
   * press read it back and reopened the list over its own dismissal. Worse now than then: the
   * options mode does not need a caret at all, so there is nothing to drop that would close it.
   *
   * Cleared by typing, by clicking in the box, and by focusing it, because each of those is a
   * person asking the box for something again.
   */
  const [dismissed, setDismissed] = useState(false);

  /*
   * Focus whenever the signal changes - the keybinding, or the "Search all chats" action.
   *
   * There is deliberately no focus-on-mount beside this. The bar used to be an editor pane that a
   * chord opened, so grabbing the caret on mount was the whole point; it now mounts once, with the
   * app, above a chat list nobody asked to leave - and a box that took the keyboard at boot would
   * swallow the first thing typed anywhere else. It would also unfold the syntax card over the chat
   * list on every cold start, which is exactly the height this panel promised not to take.
   *
   * The first run is therefore skipped rather than honoured: `focusSignal` starts at a value nobody
   * sent. Deliberately does not set `caret` either - focus is not a caret the user placed, and see
   * that field for what happens when the two are conflated.
   *
   * Skipped by *comparing the signal*, not by counting how many times this effect has run. The app
   * mounts under `React.StrictMode` (`main.tsx`), which sets an effect up, tears it down and sets
   * it up again while refs survive the rehearsal - so a `hasRun` boolean is already false by the
   * second setup, and the box would grab the caret at boot in development on the very value this
   * is meant to ignore. A remembered value cannot be fooled that way: the signal has not changed,
   * so there is nothing to honour however many times the effect is replayed.
   */
  const lastSignal = useRef(focusSignal);
  useEffect(() => {
    if (focusSignal === lastSignal.current) return;
    lastSignal.current = focusSignal;
    const node = input.current;
    if (!node) return;
    node.focus();
    node.select();
  }, [focusSignal]);

  /*
   * A search ran, so the popup goes.
   *
   * Declared **after** the focus effect on purpose. A scoped `in:<session>` action bumps both
   * signals in one render, and effects run in the order they are written: `focus()` fires first and
   * its handler clears `dismissed`, then this one sets it again. Written the other way round the
   * focus would undo the dismissal and the filter list would sit over the results.
   *
   * The same remembered-value comparison as the focus effect, and for the same reason: under
   * `React.StrictMode` an effect is set up, torn down and set up again while refs survive, so a
   * "have I run yet" boolean would fire on the value nobody sent.
   */
  const lastDismiss = useRef(dismissSignal);
  useEffect(() => {
    if (dismissSignal === lastDismiss.current) return;
    lastDismiss.current = dismissSignal;
    setDismissed(true);
    setActive(0);
    setNavigated(false);
  }, [dismissSignal]);

  const parsed = useMemo(() => parseQuery(value), [value]);
  const token = useMemo(
    () => (caret === undefined ? undefined : tokenAtCaret(value, caret)),
    [value, caret],
  );
  /**
   * The word the options list is filtered by, or `""` when there is no caret to read one under.
   *
   * Empty rather than "the last word" for a query the user was *handed* - `Ctrl+Shift+F` with a
   * remembered search, the scoped `in:<session>` action. Nobody typed a prefix, so nothing has been
   * narrowed, and the whole list is the honest answer.
   */
  const word = useMemo(
    () => (caret === undefined ? "" : wordAtCaret(value, caret).text),
    [value, caret],
  );
  /**
   * The rows on offer, and with them which mode the popup is in.
   *
   * Values win wherever there are any: a caret inside `machine:` is a question about machines, and
   * answering it with the list of filters would offer `machine:` to somebody who has just typed it.
   * A token whose values are all filtered out - `machine:Studio` on a one-machine roster - falls
   * through to nothing rather than to the options list, because a completed filter is not a request
   * for the grammar.
   */
  const rows = useMemo<Row[]>(() => {
    if (!focused || dismissed) return [];
    if (token) return suggestionsFor(token, roster).map((entry) => ({ kind: "value", ...entry }));
    const typed = word.toLowerCase();
    const named = FILTER_KEYS.filter((key) => typed.length > 0 && key.startsWith(typed));
    // A word that names no filter leaves the list whole; see the header for why it does not empty.
    const keys = named.length > 0 ? named : FILTER_KEYS;
    return keys.map((key) => ({
      kind: "option",
      key,
      label: `${key}:`,
      hint: t(`search.options.${key}`),
    }));
  }, [focused, dismissed, token, roster, word, t]);
  const options = rows[0]?.kind === "option";
  /**
   * `active` clamped to the list actually on screen.
   *
   * `active` is reset to zero by every route that *retypes* the list, but a list can also shrink
   * under a highlight nobody moved - a machine dropping off the roster while `machine:` is open is
   * enough. The raw index would then name a row that is not rendered, which `aria-activedescendant`
   * would publish to a screen reader as a live pointer at nothing.
   */
  const highlight = rows.length > 0 ? Math.min(active, rows.length - 1) : 0;
  /** Keyed by offset, so two chips reading the same text are still two independent chips. */
  const problems = useMemo(
    () => new Map(unresolved.map((entry) => [entry.token.start, entry])),
    [unresolved],
  );

  /** The X, and the second Escape. One path, so both take the answer down with the text. */
  function clear(): void {
    setActive(0);
    setNavigated(false);
    if (onClear) onClear();
    else onChange("");
  }

  /**
   * Put the caret at `at` once React has written `next` into the box.
   *
   * Deferred a frame because the input is controlled: setting a range before the new value has been
   * written to the node would position the caret in the old string. The frame is why the value is
   * re-checked - the user may have typed on in the meantime, and their caret then outranks this one
   * - and it also covers unmount, where there is no input left to place a caret in.
   */
  function placeCaret(next: string, at: number): void {
    requestAnimationFrame(() => {
      const node = input.current;
      if (!node || node.value !== next) return;
      const where = Math.min(next.length, at);
      node.setSelectionRange(where, where);
      setCaret(where);
    });
  }

  function accept(suggestion: Suggestion): void {
    if (!token) return;
    const inserted = insertion(token.key, suggestion.insert);
    // The caret comes back from `replaceRange` rather than being recomputed as
    // `token.start + inserted.length`: only that function knows what it did to the whitespace around
    // the span it edited, and a caller guessing is how the caret lands mid-word.
    const { text: next, caret: at } = replaceRange(value, token.start, token.end, inserted);
    onChange(next);
    setActive(0);
    setNavigated(false);
    // The caret goes immediately after what was just inserted, which is where typing continues.
    // Not one past it: the character there is the space before the *next* token, and stepping over
    // it would drop the next keystroke inside that token - completing `machine:Stu` in
    // `machine:Stu deploy` would give you `machine:Studio xdeploy`.
    placeCaret(next, at);
  }

  /**
   * Take a filter off the options list: write `key:` into the box and offer its values next.
   *
   * The caret lands immediately after the colon, which is *inside* the token it just wrote, so the
   * popup changes mode by itself and the machines are on screen before the user has typed a letter
   * of one. That is the whole gesture Discord's list exists for.
   *
   * Whether the half-typed word is replaced or kept is decided by whether it was ever a *prefix* of
   * this filter. `fr` + `from:` is a completion and the `fr` goes; `deploy` + `from:` is a person
   * adding a filter to a search term they have already typed, and eating that word would delete the
   * thing they came here to look for.
   */
  function acceptOption(key: TokenKey): void {
    const at = caret ?? value.length;
    const under = wordAtCaret(value, at);
    const typed = under.text.toLowerCase();
    const inserted = `${key}:`;
    let next: string;
    let to: number;
    if (typed.length > 0 && key.startsWith(typed)) {
      ({ text: next, caret: to } = replaceRange(value, under.start, under.end, inserted));
    } else {
      // Appended, with the same trailing space `replaceRange` leaves behind: both routes out of
      // this function must hand the caret an identical box to type a value into, or the two would
      // differ by a character nobody can see and only one of them would be tested.
      const head = value.replace(/\s+$/, "");
      const lead = head.length > 0 ? `${head} ` : "";
      next = `${lead}${inserted} `;
      to = lead.length + inserted.length;
    }
    onChange(next);
    setActive(0);
    setNavigated(false);
    // Explicitly *not* dismissed: the point of taking a filter is to be shown its values.
    setDismissed(false);
    placeCaret(next, to);
  }

  /** One highlight walks both modes, so one function has to know what taking a row means. */
  function acceptRow(row: Row): void {
    if (row.kind === "option") acceptOption(row.key);
    else accept(row);
  }

  /**
   * Run the search. The popup goes away with it, by way of `dismissSignal`.
   *
   * Closing is half of what the user pressed Enter for - results appear under the box, and a list of
   * filters hanging over them would cover the answer it was asked to help find - but it is not done
   * here. Enter is one of four ways a search starts and the other three never reach this function,
   * so the panel closes the popup for all of them at once. Typing reopens it.
   */
  function submit(): void {
    setActive(0);
    setNavigated(false);
    onSubmit();
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (rows.length > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current) => (current + step + rows.length) % rows.length);
      // From here on the highlight is an instruction rather than a default; see `navigated`.
      setNavigated(true);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      // A row the user *walked to* takes Enter first: they are picking a filter or completing a
      // token, and running a fan-out across every machine for a half-typed machine name is work
      // nobody asked for. A row merely sitting at 0 does not, because 0 is where the list starts
      // rather than something anybody chose - `machine:Studio` with a `Studio Two` on the roster
      // would otherwise search Studio Two on the Enter that meant "search what I typed", and with
      // the options list now open from the moment the box is focused, a bare Enter in an untouched
      // box would type `from:` at somebody instead of searching.
      const chosen = navigated ? rows[highlight] : undefined;
      if (chosen && chosen.kind === "option") acceptRow(chosen);
      else if (chosen && token && token.value !== chosen.insert) acceptRow(chosen);
      else submit();
      return;
    }
    if (event.key === "Escape") {
      /*
       * Escape closes the popup first and clears the query second, so one press never does both -
       * losing a query you only meant to stop completing would be the worse surprise.
       *
       * `preventDefault` lives *inside* the two branches, not above them. `WorkspacePageHost`
       * listens for Escape on the window and bails on `defaultPrevented`, which is how a dropdown
       * gets to close without the page closing behind it - so a blanket call here would claim every
       * Escape this box ever sees and leave the search page with no keyboard way out at all.
       */
      if (rows.length > 0) {
        event.preventDefault();
        setDismissed(true);
        setActive(0);
        setNavigated(false);
      } else if (value.length > 0) {
        event.preventDefault();
        clear();
      }
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {/* `relative` so the popup can hang *over* the answer instead of shoving it down the page.
          An inline list moved the results by its own height the moment the box took focus, which
          is the one thing the reader was looking at. */}
      <div className="relative flex items-center gap-2">
        {/* The shared field, so the query box is the same slot, radius and focus ring as every other
            input; it was a bordered box that took its outline away for a hairline ring. */}
        <Input
          ref={input}
          data-cadre-search-input
          aria-label={t("search.panel.inputAria")}
          role="combobox"
          aria-expanded={rows.length > 0}
          aria-controls="cadre-search-suggestions"
          aria-activedescendant={rows.length > 0 ? `cadre-search-suggestion-${highlight}` : undefined}
          className="h-8 min-w-0 flex-1 px-2"
          placeholder={t("search.panel.placeholder")}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
            setCaret(event.target.selectionStart ?? event.target.value.length);
            setActive(0);
            // A changed prefix is a different list, so whatever row the arrows had walked to is not
            // a choice about this one. See `navigated`.
            setNavigated(false);
            // Typing is asking for the list again, which is what makes Escape and a finished search
            // a pause rather than a door that stays shut for the rest of the session.
            setDismissed(false);
          }}
          /*
           * The caret is read back on key *up* so that arrowing about the text reopens completion
           * for whatever token it landed in - but not for Escape, whose whole job on the way down
           * was to take the caret away. Restoring it here would reopen the list the same press just
           * closed, and Escape could then never reach the branch that clears the query: the box
           * would look like it ignored the key.
           */
          onKeyUp={(event) => {
            if (event.key === "Escape") return;
            setCaret(event.currentTarget.selectionStart ?? 0);
          }}
          onClick={(event) => {
            setCaret(event.currentTarget.selectionStart ?? 0);
            setDismissed(false);
          }}
          /*
           * Focus is what opens the popup - Discord's rule, and the reason no `caret` is set here.
           * A caret set on focus would be a caret nobody placed, and the value list keys off it:
           * `Ctrl+Shift+F` onto a remembered `from:me deploy` would come up offering senders for a
           * token the user has not gone near. With no caret there is no token, so what opens is the
           * filter list - the right answer to "I have just arrived here".
           */
          onFocus={() => {
            setFocused(true);
            setDismissed(false);
            /*
             * Arriving at the list is not choosing from it. Blur leaves `navigated` standing, so a
             * highlight arrowed to before the user clicked away would still be an *instruction* on
             * the way back in - and the Enter that meant "search what I typed" would type a filter
             * at them instead. See `navigated`.
             */
            setActive(0);
            setNavigated(false);
          }}
          // Leaving the box takes the caret and the popup with it, so a panel the user has clicked
          // away from is not still holding a list open over its results.
          onBlur={() => {
            setFocused(false);
            setCaret(undefined);
          }}
          onKeyDown={onKeyDown}
        />
        {running ? (
          <Button variant="outline" size="sm" onClick={() => onCancel?.()}>
            {t("search.panel.cancel")}
          </Button>
        ) : (
          <Button size="sm" onClick={submit}>
            {t("search.panel.submit")}
          </Button>
        )}
        {value.length > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            aria-label={t("search.panel.clearAria")}
            onClick={clear}
          >
            {t("search.panel.clear")}
          </Button>
        ) : null}

        {rows.length > 0 ? (
          <div
            data-cadre-search-popup
            /*
             * `bg-card` and `shadow-sm`, where every other dropdown in the app wears `bg-popover`
             * and `shadow-md`. Not an oversight, and worth the inconsistency.
             *
             * `--popover` is a *lift* token rather than a light one: it is lighter than the card in
             * dark (`#27272d` over `#16161c`) but darker in light (`#e5e5e7` under `#f7f7f8`).
             * Those dropdowns float over a page, where a grey sheet reads as raised either way.
             * This one is pinned four pixels under the query box, which is `bg-background` - white -
             * so the same grey lands as a slab hanging off a white field rather than as the field's
             * own list, and `shadow-md` under it doubles the effect. `--card` is lighter than
             * `--popover` in light and still raised above the page in dark, so one token answers
             * both themes without a `dark:` variant, which nothing else in this app uses.
             */
            className="absolute left-0 right-0 top-full z-20 mt-1 overflow-hidden rounded-md border border-border bg-card shadow-sm"
          >
            {/* Discord's header row, and it earns its line: without it the filter list reads as a
                completion for the word being typed rather than as the box's whole vocabulary. */}
            {options ? (
              <div className={`${EYEBROW} border-b border-border px-2 py-1`}>
                {t("search.options.heading")}
              </div>
            ) : null}
            <ul
              id="cadre-search-suggestions"
              role="listbox"
              aria-label={t(options ? "search.options.listAria" : "search.tokens.suggestionsAria")}
              className="max-h-56 overflow-y-auto text-sm"
            >
              {rows.map((row, index) => (
                <li
                  key={row.kind === "option" ? row.key : `${row.insert}-${index}`}
                  id={`cadre-search-suggestion-${index}`}
                  role="option"
                  aria-selected={index === highlight}
                  className={`flex cursor-pointer items-baseline justify-between gap-2 px-2 py-1 ${
                    index === highlight ? "bg-accent text-accent-foreground" : ""
                  }`}
                  /*
                   * `onMouseDown`, not `onClick`: a click blurs the input first, and the pointer
                   * must not be the one route into this list that loses the caret it is completing
                   * against - or, for an option, the focus that keeps the popup open to show what
                   * the filter it just wrote can take.
                   */
                  onMouseDown={(event) => {
                    event.preventDefault();
                    acceptRow(row);
                  }}
                >
                  {row.kind === "option" ? (
                    <>
                      <span className="font-mono text-xs">{row.label}</span>
                      <span className="truncate text-xs text-muted-foreground">{row.hint}</span>
                    </>
                  ) : (
                    <>
                      <span className="min-w-0 flex-1 break-words">{row.label}</span>
                      {row.hint && row.hint !== row.label ? (
                        <span className="min-w-0 max-w-[50%] truncate font-mono text-xs text-muted-foreground">
                          {row.hint}
                        </span>
                      ) : null}
                    </>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {parsed.tokens.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {parsed.tokens.map((chip) => {
            const problem = problems.get(chip.start);
            return (
              <span
                key={`${chip.start}-${chip.text}`}
                data-cadre-search-chip
                className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-2xs ${
                  problem
                    ? "bg-destructive/15 text-destructive"
                    : "bg-secondary text-secondary-foreground"
                }`}
              >
                {/* The full label as the tooltip when nothing is wrong: the chip truncates, and the suffix of a
                    machine or session name is often what tells two apart. */}
                <Tooltip
                  label={problem ? describeTokenProblem(problem, t) : `${chip.key}:${chipLabel(chip, roster) || chip.text}`}
                  anchorClassName="min-w-0"
                >
                  <span className="min-w-0 truncate">{chip.key}:{chipLabel(chip, roster) || "…"}</span>
                </Tooltip>
                <Tooltip label={t("search.tokens.removeAria", { token: chip.text })}><button
                  type="button"
                  aria-label={t("search.tokens.removeAria", { token: chip.text })}
                  className={`shrink-0 rounded-full opacity-60 hover:opacity-100 ${HIT_TARGET_24} ${FOCUS_RING}`}
                  onClick={() => onChange(removeToken(value, chip))}
                >
                  <X className="h-3 w-3" aria-hidden />
                </button></Tooltip>
              </span>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

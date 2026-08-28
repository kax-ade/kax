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
 * # Completion
 *
 * Offered only for the token the caret is inside, and offered *including* when its value is empty:
 * `machine:|` is precisely the moment a list of machines is useful. The suggestion list is a
 * `listbox` with `aria-activedescendant` rather than moving focus, because focus must stay in the
 * input - the user is still typing, and every arrow press that stole focus would break the caret.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { SEARCH_HAS } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import {
  removeToken,
  replaceRange,
  parseQuery,
  tokenAtCaret,
  type QueryToken,
  type SearchRoster,
  type UnresolvedToken,
} from "../../search/query.js";
import { Button } from "../ui/button.js";
import { describeTokenProblem } from "./tokenProblem.js";

/** One completion offer. `insert` is what replaces the token's value; `label` is what the row reads. */
interface Suggestion {
  readonly insert: string;
  readonly label: string;
  readonly hint?: string;
}

export interface SearchBarProps {
  value: string;
  onChange(next: string): void;
  onSubmit(): void;
  onCancel?(): void;
  running: boolean;
  roster: SearchRoster;
  /** Tokens the planner could not use, so the bar can mark the offending chip. */
  unresolved: readonly UnresolvedToken[];
  /**
   * The box was focused. Reported, but its opposite deliberately is not.
   *
   * The panel reveals its syntax card and recent searches under a focused, empty box, and in the
   * sidebar that reveal is the only way to reach them - the column is too narrow to hold a help
   * panel open permanently beside the chat list, which is what the user came to this column for.
   *
   * There is no `onBlur` half because *blur is the wrong moment to fold it away again*. Blur fires
   * on mousedown, so a reveal that closed here would shorten the column while the button the user
   * is pressing is still under their finger: the mouseup lands somewhere else and the click never
   * happens. The panel closes on a completed click elsewhere instead - see `SearchPanel`.
   */
  onFocused?(): void;
  /**
   * Bumped to ask for focus. Any change focuses the box and selects what is in it.
   *
   * A signal rather than a `focus()` handle because the bar *stays mounted*: it lives above the
   * workspace title for the whole session, so there is no mount to hang a one-off focus on and
   * `Ctrl+Shift+F` would otherwise land on a box the user cannot see the cursor in. Selecting the
   * existing text is what makes a second press retype rather than append.
   */
  focusSignal?: number;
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
  let all: Suggestion[] = [];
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

export function SearchBar({
  value,
  onChange,
  onSubmit,
  onCancel,
  running,
  roster,
  unresolved,
  onFocused,
  focusSignal,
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

  const parsed = useMemo(() => parseQuery(value), [value]);
  const token = useMemo(
    () => (caret === undefined ? undefined : tokenAtCaret(value, caret)),
    [value, caret],
  );
  const suggestions = useMemo(() => (token ? suggestionsFor(token, roster) : []), [token, roster]);
  /** Keyed by offset, so two chips reading the same text are still two independent chips. */
  const problems = useMemo(
    () => new Map(unresolved.map((entry) => [entry.token.start, entry])),
    [unresolved],
  );

  function accept(suggestion: Suggestion): void {
    if (!token) return;
    const text = insertion(token.key, suggestion.insert);
    const next = replaceRange(value, token.start, token.end, text);
    onChange(next);
    setActive(0);
    // The caret goes immediately after what was just inserted, which is where typing continues.
    // Not one past it: the character there is the space before the *next* token, and stepping over
    // it would drop the next keystroke inside that token - completing `machine:Stu` in
    // `machine:Stu deploy` would give you `machine:Studio xdeploy`.
    //
    // Deferred a frame because the input is controlled: setting a range before React has written
    // the new value would position the caret in the old string. The frame is why the value is
    // re-checked - the user may have typed on in the meantime, and their caret then outranks this
    // one. It also covers unmount, where there is no input left to place a caret in.
    requestAnimationFrame(() => {
      const node = input.current;
      if (!node || node.value !== next) return;
      const at = Math.min(next.length, token.start + text.length);
      node.setSelectionRange(at, at);
      setCaret(at);
    });
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (suggestions.length > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current) => (current + step + suggestions.length) % suggestions.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      // A highlighted suggestion takes Enter first: the user is completing a token, and running a
      // fan-out across every machine for a half-typed machine name is work nobody asked for.
      const chosen = suggestions[active];
      if (chosen && token && token.value !== chosen.insert) accept(chosen);
      else onSubmit();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      // Escape closes the completion list first and clears the query second, so one press never
      // does both - losing a query you only meant to stop completing would be the worse surprise.
      if (suggestions.length > 0) setCaret(undefined);
      else if (value.length > 0) onChange("");
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <input
          ref={input}
          data-cadre-search-input
          aria-label={t("search.panel.inputAria")}
          role="combobox"
          aria-expanded={suggestions.length > 0}
          aria-controls="cadre-search-suggestions"
          aria-activedescendant={
            suggestions.length > 0 ? `cadre-search-suggestion-${active}` : undefined
          }
          className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
          placeholder={t("search.panel.placeholder")}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
            setCaret(event.target.selectionStart ?? event.target.value.length);
            setActive(0);
          }}
          onKeyUp={(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
          onClick={(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
          onFocus={() => onFocused?.()}
          // Leaving the box takes the caret with it, so a panel the user has clicked away from is
          // not still holding a completion list open over its results. The *reveal* below the box
          // is not closed here; see `onFocused` for why blur is the wrong moment for that.
          onBlur={() => setCaret(undefined)}
          onKeyDown={onKeyDown}
        />
        {running ? (
          <Button variant="outline" size="sm" onClick={() => onCancel?.()}>
            {t("search.panel.cancel")}
          </Button>
        ) : (
          <Button size="sm" onClick={onSubmit}>
            {t("search.panel.submit")}
          </Button>
        )}
        {value.length > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            aria-label={t("search.panel.clearAria")}
            onClick={() => onChange("")}
          >
            {t("search.panel.clear")}
          </Button>
        ) : null}
      </div>

      {suggestions.length > 0 ? (
        <ul
          id="cadre-search-suggestions"
          role="listbox"
          aria-label={t("search.tokens.suggestionsAria")}
          className="max-h-40 overflow-y-auto rounded-md border border-border bg-popover text-sm"
        >
          {suggestions.map((suggestion, index) => (
            <li
              key={`${suggestion.insert}-${index}`}
              id={`cadre-search-suggestion-${index}`}
              role="option"
              aria-selected={index === active}
              className={`flex cursor-pointer items-baseline justify-between gap-2 px-2 py-1 ${
                index === active ? "bg-accent text-accent-foreground" : ""
              }`}
              /*
               * `onMouseDown`, not `onClick`: a click blurs the input first, and the pointer must
               * not be the one route into this list that loses the caret it is completing against.
               */
              onMouseDown={(event) => {
                event.preventDefault();
                accept(suggestion);
              }}
            >
              <span>{suggestion.label}</span>
              {suggestion.hint && suggestion.hint !== suggestion.label ? (
                <span className="truncate text-[10px] text-muted-foreground">{suggestion.hint}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {parsed.tokens.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {parsed.tokens.map((chip) => {
            const problem = problems.get(chip.start);
            return (
              <span
                key={`${chip.start}-${chip.text}`}
                data-cadre-search-chip
                {...(problem ? { title: describeTokenProblem(problem, t) } : {})}
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${
                  problem
                    ? "bg-destructive/15 text-destructive"
                    : "bg-secondary text-secondary-foreground"
                }`}
              >
                {chip.key}:{chip.value || "…"}
                <button
                  type="button"
                  aria-label={t("search.tokens.removeAria", { token: chip.text })}
                  className="opacity-60 hover:opacity-100"
                  onClick={() => onChange(removeToken(value, chip))}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

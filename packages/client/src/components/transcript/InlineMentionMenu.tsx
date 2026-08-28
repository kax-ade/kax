/**
 * The `@`-menu, driven by what is being typed in the composer.
 *
 * # Why this attaches to a DOM node instead of being a controlled input
 *
 * The composer is `ComposerPrimitive.Input`, whose value assistant-ui owns; there is no prop to read
 * it from and no `onChange` to intercept. What *is* available is the node itself, and on it `value`
 * and `selectionStart` are always current. So this listens rather than controls, and writes back the
 * way a browser does: through the prototype's value setter plus a dispatched `input` event, which
 * React's synthetic system delivers to the library's own handler. Assigning `.value` directly
 * changes only what is painted and leaves the library's state holding the old string.
 *
 * # Enter is the whole problem
 *
 * The composer is `submitMode="enter"`, so Enter sends the message. While this menu is open Enter
 * must instead choose a name, and there is no way to ask assistant-ui to stand down. The keydown
 * listener therefore runs in the **capture** phase and stops the event there, which is the one place
 * it is reachable before the library's own bubble-phase handler. `preventDefault` alone is not
 * enough, and the test proves it: the message still goes.
 *
 * # Scoped to *this* composer
 *
 * The node is found by walking up to this menu's own `[data-cadre-composer-root]` and querying
 * inside it — never `document.querySelector`. Buddy mode can have two session panels mounted at
 * once, and a document-wide lookup made both menus drive the *first* composer: choosing a name in
 * the right-hand chat rewrote the draft in the left-hand one. Raised by an independent review.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { COMPOSER_FOCUS_ATTR } from "./Transcript.js";
import {
  findMentionQuery,
  matchPeople,
  replaceMentionQuery,
  type MentionCandidate,
} from "./mentionQuery.js";
import type { PickedUser } from "./mentionDraft.js";

/**
 * Write into the composer the way a keystroke would.
 *
 * See the header: the prototype setter bypasses React's instrumented one, which is what keeps the
 * node's cached value from going stale, and the dispatched `input` is what reaches the library.
 */
function writeComposer(node: HTMLTextAreaElement, text: string, caret: number): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (setter === undefined) return;
  setter.call(node, text);
  /*
    **The caret is restored before the event, not after.** Assigning `value` parks the caret at the
    end of the text, and the `input` listeners run synchronously inside `dispatchEvent` -- so
    dispatching first let `sync` read a caret nobody had put there and compute a query out of the
    whole tail. Completing `@Ca` to `@Cara, look` produced the bogus query `Cara, look`, whose key
    did not match the latch just set and therefore *cleared* it; the keyup that followed then
    reopened the menu on a mention that had already been made.

    Invisible whenever the caret ends up at the end of the text anyway, which is every case except
    the one where the name lands against punctuation -- the case whose test caught it.
  */
  node.focus();
  node.setSelectionRange(caret, caret);
  node.dispatchEvent(new Event("input", { bubbles: true }));
}

export function InlineMentionMenu({
  people,
  onPick,
  disabled = false,
}: {
  /** Everybody mentionable here, already ordered (online first). */
  people: readonly MentionCandidate[];
  /** Called with the chosen person, so the caller can remember the identity for send time. */
  onPick: (user: PickedUser) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const anchor = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  const [query, setQuery] = useState<string | undefined>();
  const [active, setActive] = useState(0);

  /**
   * The query Escape dismissed, if any.
   *
   * `sync` runs on `keyup` — *after* the keydown that dismissed the menu — and would otherwise see
   * an unchanged `@ca` and reopen it at once. Cleared as soon as the query changes, so Escape holds
   * only until the reader types something new.
   */
  const dismissed = useRef<string | undefined>(undefined);

  const matches = useMemo(
    () => (query === undefined ? [] : matchPeople(query, people)),
    [query, people],
  );

  /*
    Clamped, because `matches` can shrink without the query changing — somebody goes offline, or a
    roster arrives late. An index past the end leaves no row selected and Enter silently doing
    nothing until an arrow key repairs it. Raised by an independent review.
  */
  const selected = matches.length === 0 ? 0 : Math.min(active, matches.length - 1);

  /*
    Mirrors for the native listeners, which are registered once and must not close over stale state.
    Written in a **layout effect rather than during render**: an interrupted concurrent render can
    otherwise mutate them before its DOM is committed, and an already-attached keydown handler would
    then act on a list the reader is not looking at. Raised by an independent review.
  */
  const matchesRef = useRef<MentionCandidate[]>([]);
  const selectedRef = useRef(0);
  const peopleRef = useRef<readonly MentionCandidate[]>(people);
  useLayoutEffect(() => {
    matchesRef.current = matches;
    selectedRef.current = selected;
    peopleRef.current = people;
  }, [matches, selected, people]);

  /**
   * The `@` of a run the reader dismissed with Escape.
   *
   * Separate from {@link dismissed}, which is keyed on the exact query and so lets go the moment
   * another letter is typed. Suppressing *completion* has to outlast that: dismissing says "this is
   * not a mention", and a space typed afterwards must not overrule it.
   */
  const dismissedRun = useRef<number | undefined>(undefined);

  /** This menu's own composer — never the document's first one. See the header. */
  const composer = useCallback((): HTMLTextAreaElement | null => {
    const root = anchor.current?.closest("[data-cadre-composer-root]") ?? null;
    return root?.querySelector<HTMLTextAreaElement>(`textarea[${COMPOSER_FOCUS_ATTR}]`) ?? null;
  }, []);

  const choose = useCallback(
    (person: MentionCandidate) => {
      const node = composer();
      if (node === null) return;
      /*
        **Recomputed from the live node, not from stored state.** A caret moved by a drag-select, a
        context-menu paste or a programmatic focus does not always produce an event this component
        listens for, and a stored range would then replace the *wrong* run — silently corrupting the
        draft. Reading it here makes that class of bug unreachable rather than merely unlikely.
        Raised by an independent review.
      */
      const caret = node.selectionStart ?? 0;
      const found = findMentionQuery(node.value, caret);
      if (found === undefined) return;
      const next = replaceMentionQuery(node.value, found, caret, person.name);
      /*
        Latched **before** the write, not after. `writeComposer` dispatches an `input`, so the sync it
        triggers runs re-entrantly *inside* this call -- and with the latch set afterwards that sync
        saw an unlatched, freshly-completed run and completed it again, without end.
      */
      const completed = findMentionQuery(next.text, next.caret);
      dismissed.current =
        completed === undefined ? undefined : `${completed.start}:${completed.query}`;
      writeComposer(node, next.text, next.caret);
      /*
        **Latch the run we just completed, or it reopens the menu on itself.**

        `@Cara ` is still a well-formed query -- an `@` after whitespace, with `Cara ` between it and
        the caret -- so every later `sync` parses it, matches Cara again, and puts the menu back. The
        `input` this write dispatches is the first such sync; the `keyup` of the very Enter that
        chose is the second, and that one lands *after* `setQuery(undefined)` below, so closing here
        is not enough on its own. Shipped as a bug for exactly that reason.

        Computed from the text after the write rather than from the name, because whether a trailing
        space was added depends on what followed the caret (`NO_SPACE_BEFORE`), and a key that
        guessed wrong would latch nothing.

        Typing on clears it -- `dismissed` is compared against the *current* query, so backspacing to
        `@Car` or adding a letter reopens the menu, which is what those edits should do.
      */
      onPick({ userId: person.userId, name: person.name });
      setQuery(undefined);
      setActive(0);
    },
    [composer, onPick],
  );
  const chooseRef = useRef(choose);
  useLayoutEffect(() => {
    chooseRef.current = choose;
  }, [choose]);

  useEffect(() => {
    if (disabled) {
      setQuery(undefined);
      return;
    }
    let node: HTMLTextAreaElement | null = null;

    /**
     * Whether a space just typed finishes a name outright.
     *
     * **Exact and unique, or nothing.** `@Bob ` is exactly "Bob" *and* the start of "Bob Chen", so
     * completing it would take the choice away mid-word — the one case where a trailing space is
     * genuinely ambiguous. Requiring that nobody's name continues past the space is what tells the
     * two apart.
     *
     * Only ever from a **typed space**, which is narrower than "an input happened" and deliberately
     * so. Two things fire `input` and must not complete anything: the write this component performs
     * when a name *is* chosen — which otherwise re-enters and completes again, forever, measured at
     * ~950 iterations before the test gave up — and a paste, where the reader supplied a finished
     * string rather than pressing space. `inputType`/`data` tell all three apart.
     */
    const completion = (query: string): MentionCandidate | undefined => {
      const trimmed = query.trimEnd();
      if (trimmed === "" || trimmed === query) return undefined;
      const needle = trimmed.toLowerCase();
      const exact = peopleRef.current.filter((person) => person.name.toLowerCase() === needle);
      if (exact.length !== 1) return undefined;
      const continues = peopleRef.current.some((person) =>
        person.name.toLowerCase().startsWith(query.toLowerCase()));
      return continues ? undefined : exact[0];
    };

    const sync = (typedSpace = false): void => {
      if (node === null) return;
      const caret = node.selectionStart ?? 0;
      const found = findMentionQuery(node.value, caret);
      if (found === undefined) {
        dismissed.current = undefined;
        setQuery(undefined);
        return;
      }
      const key = `${found.start}:${found.query}`;
      if (dismissed.current === key) return;
      dismissed.current = undefined;
      if (typedSpace && dismissedRun.current !== found.start) {
        const finished = completion(found.query);
        if (finished !== undefined) {
          chooseRef.current(finished);
          return;
        }
      }
      setQuery((previous) => {
        // `active` resets only when the query changes. `sync` also runs on `keyup`, which fires
        // after the arrow key that moved the selection — resetting unconditionally put the highlight
        // back on the first row the instant it was moved off.
        if (previous !== found.query) setActive(0);
        return found.query;
      });
    };

    // Two entry points, because only one of them may complete a name. See `completion`.
    const onInput = (event: Event): void => {
      const typed = event as InputEvent;
      sync(typed.inputType === "insertText" && /^\s$/u.test(typed.data ?? ""));
    };
    const onMove = (): void => sync(false);

    const onKeyDown = (event: KeyboardEvent): void => {
      /*
        **Never touch a key the IME is using.** While composing CJK text the IME itself uses the
        arrows to pick candidates and Enter to commit, and `keydown` reports `isComposing` / `229`
        for exactly that window. Stealing those keys loses the text being composed — the worst
        outcome this component can produce, and invisible to anybody testing in English. Raised by an
        independent review.
      */
      if (event.isComposing || event.keyCode === 229) return;
      const list = matchesRef.current;
      if (list.length === 0) return;
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          event.stopPropagation();
          setActive((index) => (index + 1) % list.length);
          return;
        case "ArrowUp":
          event.preventDefault();
          event.stopPropagation();
          setActive((index) => (index - 1 + list.length) % list.length);
          return;
        case "Enter":
        case "Tab": {
          const person = list[selectedRef.current];
          if (person === undefined) return;
          // Before assistant-ui sees it; `preventDefault` alone still sends the message.
          event.preventDefault();
          event.stopPropagation();
          chooseRef.current(person);
          return;
        }
        case "Escape": {
          const current =
            node === null ? undefined : findMentionQuery(node.value, node.selectionStart ?? 0);
          if (current !== undefined) {
            dismissed.current = `${current.start}:${current.query}`;
            dismissedRun.current = current.start;
          }
          // Dismiss the menu without dismissing anything behind it — the reader is still writing.
          event.preventDefault();
          event.stopPropagation();
          setQuery(undefined);
          return;
        }
        default:
      }
    };

    const detach = (): void => {
      node?.removeEventListener("keydown", onKeyDown, true);
      node?.removeEventListener("input", onInput);
      node?.removeEventListener("keyup", onMove);
      node?.removeEventListener("click", onMove);
      node?.removeEventListener("select", onMove);
    };

    const attach = (): void => {
      const next = composer();
      if (next === node) return;
      detach();
      node = next;
      if (node === null) return;
      node.addEventListener("keydown", onKeyDown, true);
      // `input` catches typing and paste; the rest catch a caret moved without changing the text,
      // which changes which mention — if any — the caret is inside. `select` is here because a
      // drag-selection produces one and no `click`.
      node.addEventListener("input", onInput);
      node.addEventListener("keyup", onMove);
      node.addEventListener("click", onMove);
      node.addEventListener("select", onMove);
    };

    attach();
    /*
      **A MutationObserver, not a `requestAnimationFrame` loop.** The first version polled every
      frame for the lifetime of every mounted panel, including while the tab was hidden and when the
      textarea never appeared at all. The node only changes when the composer subtree is rebuilt, so
      watching for that costs nothing until it happens. Raised by an independent review.
    */
    const root = anchor.current?.closest("[data-cadre-composer-root]") ?? null;
    const observer = root === null ? undefined : new MutationObserver(attach);
    if (root !== null && observer !== undefined) {
      observer.observe(root, { childList: true, subtree: true });
    }

    return () => {
      observer?.disconnect();
      detach();
    };
  }, [composer, disabled]);

  /*
    The combobox wiring, applied to a node this component does not render.

    Focus stays in the textarea while the highlight moves, so `aria-activedescendant` is the pattern
    the ARIA authoring practices call for — without it a screen-reader user hears nothing as they
    arrow through the list, and no announcement that a list appeared at all. Set imperatively because
    the textarea belongs to assistant-ui, and torn down on cleanup so a closed menu leaves no
    `aria-controls` pointing at an element that is gone. Raised by an independent review.
  */
  useEffect(() => {
    const node = composer();
    if (node === null) return;
    const open = matches.length > 0;
    node.setAttribute("role", "combobox");
    node.setAttribute("aria-autocomplete", "list");
    node.setAttribute("aria-expanded", String(open));
    if (open) {
      node.setAttribute("aria-controls", listId);
      const person = matches[selected];
      if (person !== undefined) {
        node.setAttribute("aria-activedescendant", `${listId}-${person.userId}`);
      }
    } else {
      node.removeAttribute("aria-controls");
      node.removeAttribute("aria-activedescendant");
    }
    return () => {
      node.removeAttribute("aria-activedescendant");
      node.setAttribute("aria-expanded", "false");
    };
  }, [composer, matches, selected, listId]);

  return (
    /*
      The anchor renders even when the menu is closed, because it is what `composer()` walks up from
      to find *this* panel's field. `display: contents` so it adds no box of its own.

      `left-2` rather than `left-0`: the list is positioned against the composer root's border box
      while the field sits inside that root's `p-2`, so flush at zero it hung eight pixels left of
      the text it was completing.
    */
    <div ref={anchor} className="contents">
      {matches.length === 0 ? null : (
        <ul
          id={listId}
          role="listbox"
          aria-label={t("session.mentions.pickerAria")}
          className="absolute bottom-full left-2 z-30 mb-1 max-h-56 w-64 overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-md"
        >
          {matches.map((person, index) => (
            <li
              key={person.userId}
              id={`${listId}-${person.userId}`}
              role="option"
              aria-selected={index === selected}
              // `onMouseDown` rather than `onClick`: a click steals focus from the textarea first,
              // and the replacement has to write into a field that is still focused for the caret to
              // land where it should.
              onMouseDown={(event) => {
                event.preventDefault();
                choose(person);
              }}
              onMouseEnter={() => setActive(index)}
              className={cn(
                "flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-sm",
                index === selected ? "bg-accent" : "hover:bg-accent/60",
              )}
            >
              <span className="min-w-0 truncate">{person.name}</span>
              <span
                className={cn(
                  "shrink-0 text-[10px]",
                  person.online ? "text-ok" : "text-muted-foreground",
                )}
              >
                {person.online
                  ? t("session.mentions.pickerOnline")
                  : t("session.mentions.pickerOffline")}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

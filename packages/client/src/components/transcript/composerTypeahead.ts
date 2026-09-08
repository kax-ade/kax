/**
 * Driving a menu from what is being typed in the composer.
 *
 * Extracted from `InlineMentionMenu`, which was the only such menu until the `/` one arrived. The
 * extraction is not tidiness: every paragraph below records a bug that shipped once, and a second
 * menu written from scratch would have reproduced the lot. What is parameterised is only the
 * *parsing* — where a run starts, what matches it, what replaces it — through {@link TypeaheadSpec}.
 * Everything that touches the DOM, the keyboard or the accessibility tree is here and is shared.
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
 * The composer is `submitMode="enter"`, so Enter sends the message. While a menu is open Enter must
 * instead choose a row, and there is no way to ask assistant-ui to stand down. The keydown listener
 * therefore runs in the **capture** phase and stops the event there, which is the one place it is
 * reachable before the library's own bubble-phase handler. `preventDefault` alone is not enough, and
 * the test proves it: the message still goes.
 *
 * # Scoped to *this* composer
 *
 * The node is found by walking up to the caller's own `[data-cadre-composer-root]` and querying
 * inside it — never `document.querySelector`. Buddy mode can have two session panels mounted at
 * once, and a document-wide lookup made both menus drive the *first* composer: choosing a name in
 * the right-hand chat rewrote the draft in the left-hand one. Raised by an independent review.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { COMPOSER_FOCUS_ATTR } from "./Transcript.js";

/** The run of text the caret is inside, in UTF-16 code units. */
export interface TypeaheadRun {
  /** Index of the trigger character — or, on a later stage, of the run that stage replaces. */
  readonly start: number;
  /** What has been typed after it. */
  readonly query: string;
  /**
   * Which part of a two-stage trigger the caret is in. Absent means the only stage there is — the
   * `@` menu has one — and the `/` menu reads `"argument"` to offer a command's arguments instead
   * of its names. See `slashQuery.ts`.
   */
  readonly stage?: "name" | "argument";
  /** The command whose argument is being typed, when `stage` is `"argument"`. */
  readonly command?: string;
}

/** Two runs that would draw the same menu. */
function sameRun(a: TypeaheadRun, b: TypeaheadRun): boolean {
  return a.start === b.start && a.query === b.query && a.stage === b.stage && a.command === b.command;
}

/** A textarea edit: the whole new value, and where the caret should land in it. */
export interface TypeaheadEdit {
  readonly text: string;
  readonly caret: number;
}

/**
 * What one trigger knows about itself.
 *
 * Everything here is pure and testable without a DOM, which is the point of the split: the rules
 * that differ between `@` and `/` are exactly these four functions, and the 300 lines of event
 * handling that do not differ are not duplicated to express them.
 *
 * `T` is what the menu is *given* (people, commands); `R` is what it *draws*. They are the same
 * type for the `@` menu, and differ for the `/` menu once a second stage offers a command's
 * arguments beside its names — rows that are not commands, matched from the same command list.
 */
export interface TypeaheadSpec<T, R = T> {
  /** The run being typed at `caret`, or `undefined` when the caret is not in one. */
  find(text: string, caret: number): TypeaheadRun | undefined;
  /**
   * The rows worth offering, best first. **An empty result closes the menu.**
   *
   * `run` is what {@link TypeaheadSpec.find} returned, so a two-stage trigger can answer
   * differently per stage; a one-stage trigger ignores it.
   */
  match(query: string, items: readonly T[], run: TypeaheadRun): R[];
  /**
   * The edit that accepting `item` makes — or `undefined` for "handled, write nothing", which lets
   * a trigger act on a choice instead of inserting text for it.
   */
  replace(text: string, run: TypeaheadRun, caret: number, item: R): TypeaheadEdit | undefined;
  /** A stable identity per row, for React keys and `aria-activedescendant`. */
  key(item: R): string;
  /**
   * The row a **typed space** finishes outright, if any. Omit for a trigger with no such rule.
   *
   * Only ever consulted for a typed space, which is narrower than "an input happened" and
   * deliberately so — see the call site.
   */
  completeOnSpace?(query: string, items: readonly T[]): R | undefined;
}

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

/** What a menu component needs to render itself and stay in step with the field. */
export interface Typeahead<T> {
  /**
   * Attach to an element inside the composer root. It is what the composer lookup walks up from, so
   * it must render even when the menu is closed.
   */
  anchor: React.MutableRefObject<HTMLDivElement | null>;
  /** The rows to draw, best first. Empty means closed. */
  matches: readonly T[];
  /** Index of the highlighted row, always within `matches`. */
  selected: number;
  /** `matches.length > 0`, named so a reader of the component does not have to know that. */
  open: boolean;
  /** The listbox's id, which the composer's `aria-controls` points at. */
  listId: string;
  /** Accept a row — the same path Enter, Tab and a click take. */
  choose(item: T): void;
  /** Move the highlight, for `onMouseEnter`. */
  highlight(index: number): void;
}

export function useComposerTypeahead<T, R = T>({
  spec,
  items,
  onPick,
  disabled = false,
}: {
  spec: TypeaheadSpec<T, R>;
  /** Everything offerable, already ordered the way the menu should show it. */
  items: readonly T[];
  /** Called with the accepted row, after any edit has been written. */
  onPick?: (item: R) => void;
  disabled?: boolean;
}): Typeahead<R> {
  const anchor = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  /**
   * The run the caret is in, or `undefined` for a closed menu.
   *
   * The whole run rather than its query, because `match` is handed it: a two-stage trigger answers
   * `/goal ` and `/go` from the same items, and only the run says which stage is being asked.
   */
  const [run, setRun] = useState<TypeaheadRun | undefined>();
  const [active, setActive] = useState(0);

  /**
   * The query Escape dismissed, if any.
   *
   * `sync` runs on `keyup` — *after* the keydown that dismissed the menu — and would otherwise see
   * an unchanged `@ca` and reopen it at once. Cleared as soon as the query changes, so Escape holds
   * only until the reader types something new.
   */
  const dismissed = useRef<string | undefined>(undefined);

  /**
   * The trigger index of a run the reader dismissed with Escape.
   *
   * Separate from {@link dismissed}, which is keyed on the exact query and so lets go the moment
   * another letter is typed. Suppressing *completion* has to outlast that: dismissing says "this is
   * not a mention", and a space typed afterwards must not overrule it.
   */
  const dismissedRun = useRef<number | undefined>(undefined);

  const matches = useMemo(
    () => (run === undefined ? [] : spec.match(run.query, items, run)),
    [run, items, spec],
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
  const matchesRef = useRef<readonly R[]>([]);
  const selectedRef = useRef(0);
  const itemsRef = useRef<readonly T[]>(items);
  const specRef = useRef(spec);
  useLayoutEffect(() => {
    matchesRef.current = matches;
    selectedRef.current = selected;
    itemsRef.current = items;
    specRef.current = spec;
  }, [matches, selected, items, spec]);

  /** This menu's own composer — never the document's first one. See the header. */
  const composer = useCallback((): HTMLTextAreaElement | null => {
    const root = anchor.current?.closest("[data-cadre-composer-root]") ?? null;
    return root?.querySelector<HTMLTextAreaElement>(`textarea[${COMPOSER_FOCUS_ATTR}]`) ?? null;
  }, []);

  const choose = useCallback(
    (item: R) => {
      const node = composer();
      if (node === null) return;
      /*
        **Recomputed from the live node, not from stored state.** A caret moved by a drag-select, a
        context-menu paste or a programmatic focus does not always produce an event this hook
        listens for, and a stored range would then replace the *wrong* run — silently corrupting the
        draft. Reading it here makes that class of bug unreachable rather than merely unlikely.
        Raised by an independent review.
      */
      const caret = node.selectionStart ?? 0;
      const found = specRef.current.find(node.value, caret);
      if (found === undefined) return;
      /*
        **The run ends where the selection does, not where it starts.**

        Those are the same position for a collapsed caret, which is every ordinary keystroke — so
        this changes nothing about typing and everything about the one case it was getting wrong.
        Select the `go` of `/go` and choose `goal`, and slicing from `selectionStart` kept the
        selected text: `/goal go`. A person who highlighted something and then picked a replacement
        for it meant it to go. Raised by an independent review, which found it through the `/` menu;
        the `@` menu has always had it too, and both are fixed here because both read this line.
      */
      const end = Math.max(caret, node.selectionEnd ?? caret);
      const next = specRef.current.replace(node.value, found, end, item);
      /**
       * What the menu shows once this choice is made: nothing, unless the completion has landed the
       * caret in a run of a **different stage** — `/go` completed to `/goal ` sits at the start of
       * the argument stage, and that menu opens at once rather than waiting for a keystroke. The
       * same stage is the run just completed, and is latched below instead.
       */
      let follows: TypeaheadRun | undefined;
      if (next === undefined) {
        /*
          "Handled, write nothing." The run is still sitting in the field, so it has to be latched
          or the next `sync` reopens the menu on it — the same reasoning as the latch below, minus
          the write.
        */
        dismissed.current = `${found.start}:${found.query}`;
        dismissedRun.current = found.start;
      } else {
        /*
          Latched **before** the write, not after. `writeComposer` dispatches an `input`, so the sync
          it triggers runs re-entrantly *inside* this call -- and with the latch set afterwards that
          sync saw an unlatched, freshly-completed run and completed it again, without end.
        */
        const completed = specRef.current.find(next.text, next.caret);
        if (completed !== undefined && completed.stage !== found.stage) {
          follows = completed;
          dismissed.current = undefined;
        } else {
          dismissed.current =
            completed === undefined ? undefined : `${completed.start}:${completed.query}`;
        }
        writeComposer(node, next.text, next.caret);
      }
      /*
        **Latch the run just completed, or it reopens the menu on itself.**

        `@Cara ` is still a well-formed query -- an `@` after whitespace, with `Cara ` between it and
        the caret -- so every later `sync` parses it, matches Cara again, and puts the menu back. The
        `input` this write dispatches is the first such sync; the `keyup` of the very Enter that
        chose is the second, and that one lands *after* `setRun(undefined)` below, so closing here
        is not enough on its own. Shipped as a bug for exactly that reason.

        Computed from the text after the write rather than from the item, because whether a trailing
        space was added depends on what followed the caret, and a key that guessed wrong would latch
        nothing.

        Typing on clears it -- `dismissed` is compared against the *current* query, so backspacing to
        `@Car` or adding a letter reopens the menu, which is what those edits should do.
      */
      onPick?.(item);
      setRun(follows);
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
      setRun(undefined);
      return;
    }
    let node: HTMLTextAreaElement | null = null;

    const sync = (typedSpace = false): void => {
      if (node === null) return;
      const caret = node.selectionStart ?? 0;
      const found = specRef.current.find(node.value, caret);
      if (found === undefined) {
        dismissed.current = undefined;
        setRun(undefined);
        return;
      }
      const key = `${found.start}:${found.query}`;
      if (dismissed.current === key) return;
      dismissed.current = undefined;
      if (typedSpace && dismissedRun.current !== found.start) {
        const finished = specRef.current.completeOnSpace?.(found.query, itemsRef.current);
        if (finished !== undefined) {
          chooseRef.current(finished);
          return;
        }
      }
      setRun((previous) => {
        // `active` resets only when the run changes. `sync` also runs on `keyup`, which fires
        // after the arrow key that moved the selection — resetting unconditionally put the highlight
        // back on the first row the instant it was moved off. Compared by value and the *previous*
        // object returned when nothing moved, because `find` mints a fresh object per call: handing
        // React a new one on every keyup would re-render and re-match a menu nothing changed in.
        if (previous !== undefined && sameRun(previous, found)) return previous;
        setActive(0);
        return found;
      });
    };

    /*
      Two entry points, because only one of them may complete an item.

      A typed space is narrower than "an input happened" and deliberately so. Two things fire `input`
      and must not complete anything: the write this hook performs when an item *is* chosen — which
      otherwise re-enters and completes again, forever, measured at ~950 iterations before the test
      gave up — and a paste, where the reader supplied a finished string rather than pressing space.
      `inputType`/`data` tell all three apart.
    */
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
        outcome this hook can produce, and invisible to anybody testing in English. Raised by an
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
          const item = list[selectedRef.current];
          if (item === undefined) return;
          // Before assistant-ui sees it; `preventDefault` alone still sends the message.
          event.preventDefault();
          event.stopPropagation();
          chooseRef.current(item);
          return;
        }
        case "Escape": {
          const current =
            node === null ? undefined : specRef.current.find(node.value, node.selectionStart ?? 0);
          if (current !== undefined) {
            dismissed.current = `${current.start}:${current.query}`;
            dismissedRun.current = current.start;
          }
          // Dismiss the menu without dismissing anything behind it — the reader is still writing.
          event.preventDefault();
          event.stopPropagation();
          setRun(undefined);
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
      // which changes which run — if any — the caret is inside. `select` is here because a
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
    The autocomplete wiring, applied to a node this hook does not render.

    Focus stays in the textarea while the highlight moves, so `aria-activedescendant` is what
    announces the change — without it a screen-reader user hears nothing as they arrow through the
    list. Set imperatively because the textarea belongs to assistant-ui.

    # Why there is no `role="combobox"` here

    There was, and it was a defect: it was set unconditionally, so **every session** left its
    composer claiming a role that `<textarea>` may not have. [ARIA in HTML] is explicit — for
    `textarea` the allowed roles are "no `role` other than `textbox`, which is NOT RECOMMENDED",
    and the allowed attributes are "global `aria-*` attributes and any `aria-*` attributes
    applicable to the `textbox` role". So the conforming choice is to set no `role` at all and let
    the implicit `textbox` stand.

    That is not spec pedantry, and it was measured rather than assumed. In Chromium's accessibility
    tree a `<textarea role="combobox">` loses the `multiline` property outright, while the same
    textarea left alone keeps `multiline: true` — a screen-reader user stops being told the field
    takes more than one line, and loses the by-line navigation that goes with it. Under the old code
    that cost was paid permanently, in sessions where nobody ever typed an `@`.

    Nothing is given up by dropping it. Every attribute the menu needs is supported on `textbox`:
    `aria-activedescendant`, `aria-autocomplete` and `aria-haspopup` are in its Supported States and
    Properties, and `aria-controls` is inherited (WAI-ARIA 1.2 and 1.3, §`textbox`). And the
    remote-highlight mechanism is specified for this role by name: §4.3.2 requires a user agent to
    fire a focus event on the referenced element when `aria-activedescendant` changes, for an
    element "owned by an element that is controlled by an element with role of `combobox`,
    **`textbox`** or `searchbox` with an `aria-activedescendant` attribute". Chromium bears that
    out — it resolves the `activedescendant` relation to the remote option identically for the two
    roles; `multiline` is the only thing that differs.

    `aria-haspopup` and `aria-controls` are not decoration: `aria-autocomplete="list"` carries a MUST
    that the element also specify `aria-controls` for the collection and an `aria-haspopup` matching
    that collection's role. The old code set `aria-autocomplete` unconditionally while
    `aria-controls` came and went, and never set `aria-haspopup` at all, so it breached that
    requirement in both states.

    The one attribute with no `textbox` equivalent is `aria-expanded`, which is not in that role's
    supported or inherited lists in either 1.2 or 1.3. Its job — telling the reader a list just
    appeared — is done instead by the polite status region each menu renders, which also carries the
    count `aria-expanded` never could. A focus-time property could not have done that job anyway:
    focus never moves when a menu opens.

    Split in two so arrowing through the list rewrites only `aria-activedescendant`, rather than
    tearing down and reinstating the controls relation on every keystroke.

    # Layout effects, not passive ones

    React commits the list's insertion and removal in the mutation phase, and a passive effect runs
    *after* the browser may have painted. On close that left `aria-controls` and
    `aria-activedescendant` pointing at a `<ul>` that was already gone, for a frame. A layout effect
    runs inside the same commit, so the accessibility tree never observes the half-written state —
    the same reasoning as the mirrors above, and the reason those are layout effects too. Raised by
    an independent review.

    [ARIA in HTML]: https://www.w3.org/TR/html-aria/#el-textarea
  */
  const open = matches.length > 0;
  const activeItem = open ? matches[selected] : undefined;
  const activeId = activeItem === undefined ? undefined : spec.key(activeItem);

  useLayoutEffect(() => {
    const node = composer();
    if (node === null || !open) return;
    node.setAttribute("aria-autocomplete", "list");
    node.setAttribute("aria-haspopup", "listbox");
    node.setAttribute("aria-controls", listId);
    /*
      All of it comes off again when the menu closes — including on unmount, so a torn-down panel
      leaves no `aria-controls` pointing at an element that is gone. A closed composer is a plain
      multiline textbox with nothing of this hook's on it at all.

      Removed outright rather than restored to a remembered value: assistant-ui sets none of these
      on the composer, which the e2e asserts of the real field in its closed state. If it ever
      starts to, that assertion fails rather than this silently eating somebody else's attribute.
    */
    return () => {
      node.removeAttribute("aria-autocomplete");
      node.removeAttribute("aria-haspopup");
      node.removeAttribute("aria-controls");
    };
  }, [composer, open, listId]);

  useLayoutEffect(() => {
    const node = composer();
    if (node === null || activeId === undefined) return;
    node.setAttribute("aria-activedescendant", `${listId}-${activeId}`);
    return () => node.removeAttribute("aria-activedescendant");
  }, [composer, activeId, listId]);

  return { anchor, matches, selected, open, listId, choose, highlight: setActive };
}

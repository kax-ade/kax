/**
 * The `@`-menu, driven by what is being typed in the composer.
 *
 * All of the mechanism — the capture-phase Enter, the prototype value setter, the re-entrancy
 * latches, the IME guard, the composer scoping and the aria wiring — lives in
 * {@link useComposerTypeahead}, which this shares with the `/` menu. What is left here is what is
 * peculiar to naming a person: the completion rule below, and the rows.
 */

import { useMemo } from "react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import {
  useComposerTypeahead,
  type TypeaheadSpec,
} from "./composerTypeahead.js";
import { TypeaheadPopover } from "./TypeaheadPopover.js";
import {
  findMentionQuery,
  matchPeople,
  replaceMentionQuery,
  type MentionCandidate,
} from "./mentionQuery.js";
import type { PickedUser } from "./mentionDraft.js";

/**
 * Whether a space just typed finishes a name outright.
 *
 * **Exact and unique, or nothing.** `@Bob ` is exactly "Bob" *and* the start of "Bob Chen", so
 * completing it would take the choice away mid-word — the one case where a trailing space is
 * genuinely ambiguous. Requiring that nobody's name continues past the space is what tells the two
 * apart.
 */
function completeOnSpace(
  query: string,
  people: readonly MentionCandidate[],
): MentionCandidate | undefined {
  const trimmed = query.trimEnd();
  if (trimmed === "" || trimmed === query) return undefined;
  const needle = trimmed.toLowerCase();
  const exact = people.filter((person) => person.name.toLowerCase() === needle);
  if (exact.length !== 1) return undefined;
  const continues = people.some((person) =>
    person.name.toLowerCase().startsWith(query.toLowerCase()));
  return continues ? undefined : exact[0];
}

/**
 * The `@` trigger's rules, and nothing else.
 *
 * Module-level because it closes over nothing: the hook hands `items` to every method that needs
 * them. That matters beyond tidiness — the spec is a dependency of the hook's memos, so a fresh
 * object per render would recompute the match list on every keystroke of unrelated state.
 */
const MENTION_SPEC: TypeaheadSpec<MentionCandidate> = {
  find: findMentionQuery,
  match: matchPeople,
  replace: (text, run, caret, person) => replaceMentionQuery(text, run, caret, person.name),
  key: (person) => person.userId,
  completeOnSpace,
};

export function InlineMentionMenu({
  people,
  onPick,
  disabled = false,
}: {
  /** Everybody mentionable here, already ordered (self first, then online). */
  people: readonly MentionCandidate[];
  /** Called with the chosen person, so the caller can remember the identity for send time. */
  onPick: (user: PickedUser) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const pick = useMemo(
    () => (person: MentionCandidate) => onPick({ userId: person.userId, name: person.name }),
    [onPick],
  );
  const menu = useComposerTypeahead<MentionCandidate>({
    spec: MENTION_SPEC,
    items: people,
    onPick: pick,
    disabled,
  });

  return (
    /*
      The anchor renders even when the menu is closed, because it is what the hook's composer lookup
      walks up from to find *this* panel's field. `display: contents` so it adds no box of its own.

      `left-2` rather than `left-0`: the list is positioned against the composer root's border box
      while the field sits inside that root's `p-2`, so flush at zero it hung eight pixels left of
      the text it was completing.
    */
    <div ref={menu.anchor} className="contents">
      {/*
        What `aria-expanded` used to say, said in a way a `textbox` is allowed to say it.

        Rendered **always**, with only its text changing: a live region inserted into the DOM at the
        same moment as its first content is routinely missed, because assistive technology has to
        have been watching the node already.

        Keyed on the count alone, deliberately. Arrowing through the list is announced by
        `aria-activedescendant`, and a region that also changed with the highlight would say every
        name twice. Emptying it on close announces nothing, which is right — a list going away is
        not news worth interrupting for.
      */}
      <div role="status" className="sr-only">
        {menu.open ? t("session.mentions.pickerAvailable", { count: menu.matches.length }) : ""}
      </div>
      <TypeaheadPopover anchor={menu.anchor} open={menu.open} widthPx={256} maxHeightPx={224}>
        {(style) => (
        <ul
          id={menu.listId}
          role="listbox"
          aria-label={t("session.mentions.pickerAria")}
          style={style}
          onMouseDown={(event) => event.preventDefault()}
          className="surface-pop overflow-y-auto rounded-md bg-popover p-1 shadow-md"
        >
          {menu.matches.map((person, index) => (
            <li
              key={person.userId}
              id={`${menu.listId}-${person.userId}`}
              role="option"
              aria-selected={index === menu.selected}
              // `onMouseDown` rather than `onClick`: a click steals focus from the textarea first,
              // and the replacement has to write into a field that is still focused for the caret to
              // land where it should.
              onMouseDown={(event) => {
                event.preventDefault();
                menu.choose(person);
              }}
              onMouseEnter={() => menu.highlight(index)}
              className={cn(
                "flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-sm",
                index === menu.selected ? "bg-accent" : "hover:bg-accent/60",
              )}
            >
              <span className="min-w-0 truncate">{person.name}</span>
              {/*
                The reader's own row says `(You)` where everybody else's says online or offline.
                Both would be noise: you are trivially online, and what a reader needs to know when
                their own name appears in a list of people to notify is that it is them.
              */}
              <span
                className={cn(
                  "shrink-0 text-2xs",
                  person.self || person.online ? "text-ok" : "text-muted-foreground",
                )}
              >
                {person.self
                  ? t("session.mentions.pickerYou")
                  : person.online
                    ? t("session.mentions.pickerOnline")
                    : t("session.mentions.pickerOffline")}
              </span>
            </li>
          ))}
        </ul>
        )}
      </TypeaheadPopover>
    </div>
  );
}

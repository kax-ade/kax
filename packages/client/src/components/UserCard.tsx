/**
 * A person's profile, anchored to whatever named them.
 *
 * # Why a card and not an editor pane or a modal
 *
 * This began as an editor input opened into the buddy layout's right column, which worked for
 * exactly one caller — the transcript — and could never work for the others. A person's name appears
 * in the machine settings **modal**, in the presence avatars, and in the workspace member list; none
 * of those has an editor area to open into, and a modal cannot sensibly reveal something behind
 * itself. The pane's host requirement was invisible while the transcript was the only caller.
 *
 * A modal was the other candidate and is worse in the same place: machine settings is already a
 * modal, so a profile modal opened from it is a modal stacked on a modal.
 *
 * A popover has no host requirement at all. It is portalled, so it escapes the settings modal's
 * clipping; Radix's layer system nests it correctly inside that modal's dismissable layer, so
 * clicking inside the card does not dismiss the dialog underneath. It is also *anchored to the thing
 * you clicked*, which is what "who is this?" actually wants — neither of the alternatives keeps the
 * reader's place.
 *
 * # Click, not hover
 *
 * A hover card is hostile on touch and fires by accident when scanning a transcript full of
 * mentions. Opening on click is deliberate. Hover-after-delay could be layered onto this component
 * later; the reverse is not true, because a hover-only affordance has no keyboard or touch story.
 */

import type { ReactNode } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.js";
import { Tooltip } from "./ui/tooltip.js";
import { UserProfile } from "./UserProfile.js";
import { cn } from "../lib/utils.js";

export function UserCard({
  userId,
  fallbackName,
  sessionId,
  children,
  className,
  label,
  title,
}: {
  userId: string;
  /**
   * The name to show when this relay cannot resolve `userId` — the snapshot a mention carried.
   *
   * Only the mention path has one. Every other caller is naming somebody the client can already see,
   * so it passes nothing and {@link UserProfile} resolves the live name.
   */
  fallbackName?: string;
  /**
   * The conversation this card was opened from, when it was opened from one.
   *
   * Only presence has it, and it is what turns the card from a description into a control: a role
   * is held *per session*, so granting one needs to know which. Optional because the mention and
   * machine-list callers are naming somebody outside any particular conversation - they get the
   * read-only card, which is what they had before this prop existed.
   */
  sessionId?: string;
  /** Whatever named the person: an `@mention` run, an author heading, an avatar, a table row. */
  children: ReactNode;
  className?: string;
  /**
   * What a screen reader hears on the trigger, and what the content dialog is named.
   *
   * Required rather than derived from `children`, because half the triggers are avatars whose text
   * is two initials — "BE" says nothing about opening a profile, and the caller is the only party
   * that knows which name it is wrapping.
   */
  label: string;
  /**
   * Hover text, when the trigger has something to explain that its label does not.
   *
   * Only the mention path uses it: a greyed `@name` needs to say *why* it is grey without being
   * clicked, and that sentence is longer than a label wants to be.
   */
  title?: string;
}) {
  return (
    <Popover>
      <Tooltip label={title} anchorClassName="align-baseline">
        <PopoverTrigger
          type="button"
          aria-label={label}
          // `text-left` and `align-baseline`: a trigger wrapping an inline run inside a paragraph must
          // not become a block or shift the line it sits on.
          className={cn("text-left align-baseline", className)}
          onClick={(event) => {
            // The row underneath is often clickable too — a chat row, a permissions row. Asking who
            // somebody is should not also open their conversation.
            event.stopPropagation();
          }}
        >
          {children}
        </PopoverTrigger>
      </Tooltip>
      {/* **Named**, because Radix gives popover content `role="dialog"` and a dialog with no
          accessible name is announced as just "dialog" once focus moves into it -- the reader has
          opened something about a person and is not told which person. The trigger's own label does
          not carry over; the content needs its own. Raised by an independent review. */}
      <PopoverContent align="start" aria-label={label} className="w-64 p-3">
        <UserProfile
          userId={userId}
          {...(fallbackName === undefined ? {} : { fallbackName })}
          {...(sessionId === undefined ? {} : { sessionId })}
        />
      </PopoverContent>
    </Popover>
  );
}

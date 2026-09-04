/**
 * Who somebody is, as far as this client can tell.
 *
 * Deliberately fed from **data the client already holds** — the share roster, presence, the session
 * list — and not from a new relay route. Everything worth saying about a colleague in this context
 * is already on the wire for other reasons, and a profile endpoint would be a second source of truth
 * for a display name that is already synced.
 *
 * The interesting case is the one where it can say almost nothing: a mention minted on another relay
 * names a `userId` from a namespace this client cannot resolve. Saying so plainly is the point — the
 * alternative is a name with no explanation, which reads as a bug.
 *
 * # This is a card body, not a page
 *
 * It began as an editor pane opened in the buddy layout's right column, and that was the wrong shape
 * for two reasons that only became visible once a second caller wanted it. The content is five facts,
 * which is a card rather than a document; and the *other* places a person's name appears -- the
 * machine settings modal among them -- have no editor area to open into, so a pane could only ever
 * serve the transcript. Sized and padded for a popover accordingly; {@link UserCard} is the popover.
 */

import { useMemo } from "react";
import type { PresenceViewer } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { selectViewerUserId } from "../store/context.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { Avatar } from "./Avatar.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

/** A relay role as the share roster spells it, narrowed to what this surface prints. */
function roleLabel(t: ReturnType<typeof useT>, effective: string | undefined): string | undefined {
  if (effective === undefined || effective === "none") return undefined;
  return t(`session.profile.role.${effective}` as never);
}

/** The roles a session owner may hand out, in the order the control offers them. */
const GRANTABLE_ROLES = ["owner", "collaborator", "observer"] as const;

export function UserProfile({
  userId,
  fallbackName,
  sessionId,
}: {
  userId: string;
  /**
   * The name the mention was written under, when this relay cannot resolve `userId` itself.
   *
   * Without it this pane headed a foreign user with their raw id while stating underneath that "only
   * the name they were mentioned under is known" -- so the one fact it claimed to have was the one
   * thing it did not show. Ranked *below* both live sources, since a resolvable user's current name
   * beats any snapshot.
   */
  fallbackName?: string;
  /**
   * The conversation this card was opened from, if any - which decides whether it is a description
   * or a control.
   *
   * A relay role is per session, so without one there is nothing `grantRole` could be called with
   * and the Access row stays the read-only text it has always been. See {@link UserCard}.
   */
  sessionId?: string;
}) {
  const t = useT();
  const controller = useController();
  const presence = useSessionState((s) => s.presence);
  const knownUsers = useSessionState((s) => s.knownUsers);
  /*
    Who *this reader* is in the context the roster came from -- `selectViewerUserId`, never
    `state.userId` on its own.

    `state.userId` is the per-install `gui-xxxxxx` minted at startup, and its own docstring says no
    other participant has ever seen it. A presence roster in a relay context carries relay ids, so
    comparing against it never matches: `mayGrant` below was false for every viewer in every shared
    session, and since the strip this card replaced was the only other way to grant a role, that
    silently removed role granting from the product. The strip itself read `selectViewerUserId`;
    the move here lost it.
  */
  const me = useSessionState(selectViewerUserId);
  const mentions = useSessionState((s) => s.mentions);

  /*
    The named session's roster first, when there is one, and every session's after it.

    The two can disagree: somebody can be an owner here and an observer next door, and the card was
    opened from *this* conversation - so answering from whichever roster happened to be first in a
    Map's iteration order would print a role for a session the reader is not looking at, and offer a
    control that changed a different one.
  */
  const found = useMemo(() => {
    const fromViewers = (viewers: readonly PresenceViewer[]) => {
      const viewer = viewers.find((candidate) => candidate.userId === userId);
      if (viewer === undefined) return undefined;
      return {
        name: viewer.name,
        online: true,
        effective: viewer.role,
        verified: viewer.verified === true,
        avatar: viewer.avatar,
        /**
         * Whether this came from the roster the card was opened from - which is the only roster
         * whose *role* may be shown or changed here.
         *
         * The fallback below deliberately keeps answering the name/online questions from any
         * roster, because those are the same answer everywhere. A role is not: somebody can be an
         * owner here and an observer next door, so printing the neighbour's role under a heading
         * that says "Access" - or worse, offering a control whose current value came from one
         * session and whose `grantRole` targets another - is the exact confusion the ordering above
         * was written to avoid, left open on the path where they are no longer in this session at
         * all.
         */
        inThisSession: false,
      };
    };
    if (sessionId !== undefined) {
      const here = fromViewers(presence.get(sessionId) ?? []);
      if (here !== undefined) return { ...here, inThisSession: true };
    }
    /*
      Presence first, and it answers two questions at once: whether they are attached *right now*,
      and their name as a live client reports it. `knownUsers` is the fallback and is where somebody
      who has detached still has a name -- it accumulates rather than pruning, which is what makes an
      hour-old mention still nameable.
    */
    for (const viewers of presence.values()) {
      const elsewhere = fromViewers(viewers);
      if (elsewhere !== undefined) return elsewhere;
    }
    const known = knownUsers.get(userId);
    if (known !== undefined) {
      return {
        name: known.name, online: false, effective: undefined, verified: false,
        avatar: undefined, inThisSession: false,
      };
    }
    return undefined;
  }, [userId, sessionId, presence, knownUsers]);

  /** How many chats this person is currently owed an answer in, as far as this client has been told. */
  const owed = useMemo(() => {
    let total = 0;
    for (const pending of mentions.values()) total += pending[userId] ?? 0;
    return total;
  }, [mentions, userId]);

  // Only ever the role held *here*. A person visible through the elsewhere-fallback has an
  // `effective` from another conversation, and this surface has no honest way to caption it.
  const role = found?.inThisSession === true || sessionId === undefined
    ? roleLabel(t, found?.effective)
    : undefined;
  /*
    Whether this card may *change* the role rather than only print it - the same three-part condition
    the deleted `Viewing:` strip applied inline, moved here with the control it guards.

    The self-exclusion is not politeness: an owner who demoted themselves would be the last owner
    gone from a session nobody else can grant on, and the strip has always refused it for that
    reason.
  */
  const mayGrant = sessionId !== undefined
    && userId !== me
    // `inThisSession` and not merely `found !== undefined`: a control fed by a neighbouring
    // roster would show a role from one session and grant into another.
    && found?.inThisSession === true
    && (presence.get(sessionId) ?? []).find((viewer) => viewer.userId === me)?.role === "owner";
  // The heading only. A snapshot says nothing about status or access, so it deliberately does not
  // become a `found` -- the "not in this relay" panel still has to appear beneath it.
  const heading = found?.name ?? fallbackName ?? userId;

  return (
    <div className="flex flex-col gap-3" data-cadre-profile={userId}>
      <header className="flex items-center gap-2.5">
        <Avatar
          userId={userId}
          name={heading}
          {...(found?.avatar === undefined ? {} : { avatar: found.avatar })}
          size={36}
          letters={2}
        />
        <div className="min-w-0">
          <h2 className="truncate text-sm font-medium">{heading}</h2>
          {/* The id, always, and not only as a fallback. Two people can share a display name, and
              this pane is reached by clicking a name in a message — so the id is what tells the
              reader which of them they are looking at. */}
          <p className="truncate text-xs text-muted-foreground">{userId}</p>
        </div>
      </header>

      {found === undefined ? (
        /* The sentence this pane exists for. A `userId` is minted by a relay and one machine can be
           bound to several at once, so an unresolvable id is the *expected* outcome for a mention
           made elsewhere — not an error, and not something to render as a blank profile.

           `text-foreground` rather than `text-muted-foreground` since #513: `--muted` is a measured
           step off the card now, and `--muted-foreground` on it is 3.88 — under the 4.5 body-text
           floor, at 12px. The note stays quiet through its fill and its size instead.

           And the fill is at **full strength** for the same change's sake. `bg-muted/60` composites
           60% of the raised surface back towards the card it sits on — `#ececee` on `#f7f7f8` in the
           default light palette, about 1.09, which is *under* the 1.1 the token is measured to clear.
           The `/60` was a way to soften a fill that used to be the card exactly; now that the token
           is a measured step, softening it is spending the thing that makes it visible. (Raised by
           an independent review.) */
        <p role="note" className="rounded-md bg-muted p-2.5 text-xs text-foreground">
          {t("session.profile.unknown")}
        </p>
      ) : (
        <dl className="flex flex-col gap-1.5 text-xs">
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-muted-foreground">{t("session.profile.status")}</dt>
            <dd className={cn("font-medium", found.online ? "text-ok" : "text-muted-foreground")}>
              {found.online ? t("session.profile.online") : t("session.profile.offline")}
            </dd>
          </div>
          {mayGrant && sessionId !== undefined ? (
            <div className="flex items-center justify-between gap-4">
              <dt className="text-muted-foreground">{t("session.profile.access")}</dt>
              <dd>
                <Select
                  value={found.effective ?? "collaborator"}
                  onValueChange={(next) =>
                    controller.grantRole(sessionId, userId, next as (typeof GRANTABLE_ROLES)[number])
                  }
                >
                  {/* `bg-accent` is the trigger's own fill and stays: inside a popover the
                      background token is the card's own colour, and the control would lose its
                      shape against it. */}
                  <SelectTrigger
                    size="xs"
                    className="font-medium"
                    aria-label={t("session.sessionPanel.roleSelectAria", { name: heading })}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {/* The `value` is the wire enum and never moves; only the label is translated. */}
                    {GRANTABLE_ROLES.map((option) => (
                      <SelectItem key={option} value={option}>
                        {t(`session.profile.role.${option}` as never)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </dd>
            </div>
          ) : role !== undefined ? (
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">{t("session.profile.access")}</dt>
              <dd className="font-medium">{role}</dd>
            </div>
          ) : null}
          {/*
            The tick the strip carried, now a labelled fact. It drew a bare check beside a name and
            meant "this relay authenticated them, rather than a daemon merely reporting them" - a
            security-relevant distinction nobody could have read off the glyph.
          */}
          {found.verified ? (
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">{t("session.sessionPanel.verifiedAria")}</dt>
              <dd className="font-medium text-ok">{t("session.sessionPanel.verifiedTitle")}</dd>
            </div>
          ) : null}
          {owed > 0 ? (
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">{t("session.profile.owed")}</dt>
              <dd className="font-medium">{t("session.profile.owedCount", { count: owed })}</dd>
            </div>
          ) : null}
        </dl>
      )}

      {userId === me ? (
        <p className="text-[11px] italic text-muted-foreground">{t("session.profile.isYou")}</p>
      ) : null}
    </div>
  );
}

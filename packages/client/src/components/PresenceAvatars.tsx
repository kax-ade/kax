import { useShallow } from "zustand/react/shallow";
import { cn } from "../lib/utils.js";
import { useT } from "../i18n/index.js";
import { useSessionState } from "../react/context.js";
import { Avatar } from "./Avatar.js";
import { useRelayOffline } from "./relayOffline.js";
import { UserCard } from "./UserCard.js";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";

/**
 * Who else is in this conversation, as faces on the session header.
 *
 * # Why this replaced a row of its own
 *
 * It was a `Viewing: SC BE CA` strip under the header, with a role `<select>` beside each name. That
 * cost a whole row of a chat pane to say something nobody reads twice, and the two-letter initials
 * it drew are the reason `UserCard` exists at all - "who is BE?" is a question the strip provoked
 * and could not answer. The faces move up onto the header, where in buddy mode `titleBarSlot`
 * portals them into the editor group's own action row; the *controls* move into the card behind each
 * face, which is where a per-person action belongs and where there is room to label it.
 *
 * # It keeps the strip's announcement duty
 *
 * `role="status"`: who is watching changes without the reader doing anything, and a silent change is
 * how you come to be typing in front of an audience you were never told about. Polite, so it never
 * interrupts. This is the property the deleted block's own comment said it existed for, and dropping
 * it would have been a silent accessibility regression behind a visual change.
 */
export function PresenceAvatars({ sessionId, fetchImpl }: {
  sessionId: string;
  /**
   * The fetch each picture is read with, injected the way `relay/*.ts` and `ArchivedSessionView`
   * take theirs. Production passes nothing; the screenshot scenario passes one so the *image* path
   * is captured rather than only the initials fallback, which is otherwise all a page with no relay
   * behind it can ever draw.
   */
  fetchImpl?: typeof fetch;
}) {
  const t = useT();
  const viewers = useSessionState(useShallow((s) => s.presence.get(sessionId) ?? []));
  /*
    Only a relay can verify anybody, so only a relay context may mark the absence.

    `verified` is undefined for every viewer a daemon declared, which in a purely local context is
    every viewer there is -- marking them all would grey out the whole roster and say "not verified
    by the relay" about a box with no relay. The same distinction `machineAccessState` draws when it
    answers `"local"` before consulting anything else.
  */
  const relayScoped = useSessionState((s) => s.relayScoped);
  /*
    **Hidden while the relay is unreachable, not greyed** — the one surface in the offline set that
    is not disabled in place.

    The rule everywhere else is that a control which will work again should stay visible and say
    why. This is not a control: it is a live claim *about other people*, made from a list that
    stopped being able to refresh the moment the relay went away. Held across an outage it would go
    on naming colleagues who have since closed the session, for as long as the window stays open —
    which is exactly the reasoning `forgetPresence` records for dropping the list on a drop, applied
    to the render. There is nothing to grey out and nothing true to say.
  */
  const relayOffline = useRelayOffline();
  if (relayOffline) return null;
  if (viewers.length === 0) return null;

  const visible = viewers.slice(0, 3);
  const overflow = viewers.length - visible.length;

  return (
    <span
      role="status"
      aria-label={t("session.sessionPanel.viewersAria")}
      className="inline-flex shrink-0 items-center gap-0.5"
    >
      {visible.map((viewer) => (
        <UserCard
          key={viewer.userId}
          userId={viewer.userId}
          sessionId={sessionId}
          // A 24px box to hit around the 20px face, like the overflow count beside it.
          className="inline-flex h-6 w-6 items-center justify-center rounded-full"
          label={t(
            relayScoped && viewer.verified !== true
              ? "session.profile.openCardUnverifiedAria"
              : "session.profile.openCardAria",
            { name: viewer.name },
          )}
        >
          <Avatar
            userId={viewer.userId}
            name={viewer.name}
            {...(viewer.avatar === undefined ? {} : { avatar: viewer.avatar })}
            size={20}
            {...(fetchImpl === undefined ? {} : { fetchImpl })}
            className={cn(
              // The only ring the sweep left, and at this size it is the whole of the owner marker
              // rather than a decoration on one: there is no room for a second fill or a label.
              viewer.role === "owner" && "ring-1 ring-warn",
              viewer.role === "observer" && "opacity-60",
              /*
                An *unverified* viewer is marked, rather than a verified one.

                The strip this replaced drew a `✓` beside every relay-verified name. A 20px circle
                has no room for that, and copying it would in any case have marked the ordinary case
                and left the exceptional one looking like a plain face. `verified` is absent for a
                viewer a *daemon* declared, and a daemon can assert any `userId` and `name` it likes
                (`state.rs`) -- so the roster can show a name of somebody's choosing beside the real
                owner of that id's picture. The relay does strip `Avatar` from local viewers, so no
                token is spoofable; what is spoofable is the pairing, and this is what says so
                without a click. The label carries it too, because a desaturated circle is not an
                affordance a screen reader has.
              */
              relayScoped && viewer.verified !== true && "grayscale",
            )}
          />
        </UserCard>
      ))}
      {/*
        The count, not the faces, past three: four 20px circles is already most of what a narrow
        pane's header has left after the title and the verbs.

        It is a *button*, though, and that is not polish. `UserProfile` is the only place in the app
        a role can be granted -- the share dialog does not offer one -- so an inert "+2" would have
        left a session owner with five viewers unable to change the fifth one's role at all, and
        would have hidden the verified fact for those people from a keyboard reader as well. The
        overflow therefore opens the rest of the roster, and each row there is the same trigger the
        visible faces are.
      */}
      {overflow > 0 ? <OverflowViewers
          sessionId={sessionId}
          relayScoped={relayScoped}
          viewers={viewers.slice(visible.length)}
          {...(fetchImpl === undefined ? {} : { fetchImpl })}
        /> : null}
      {/*
        The names, for a reader who cannot see the circles. `Avatar` is `aria-hidden` and each
        trigger's label is "about <name>", which is a fine thing to *reach* but a poor thing to be
        told on a change - so the status region carries a plain sentence of its own.
      */}
      <span className="sr-only">
        {t("session.sessionPanel.viewersAnnounce", { names: viewers.map((v) => v.name).join(", ") })}
      </span>
    </span>
  );
}

/**
 * The viewers the header had no room for, behind their count.
 *
 * A nested popover, which Radix handles: the card opened from a row here layers on top of this list
 * rather than dismissing it, the same property {@link UserCard} relies on to open inside the machine
 * settings modal.
 */
function OverflowViewers({ sessionId, relayScoped, viewers, fetchImpl }: {
  sessionId: string;
  /** Whether "unverified" means anything here; see the same condition on the visible faces. */
  relayScoped: boolean;
  viewers: readonly { userId: string; name: string; avatar?: string; role?: string; verified?: boolean }[];
  fetchImpl?: typeof fetch;
}) {
  const t = useT();
  const label = t("session.sessionPanel.viewersMoreAria", { count: viewers.length });

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        aria-label={label}
        className={`inline-flex min-w-6 justify-center rounded px-0.5 text-2xs text-muted-foreground hover:text-foreground ${HIT_TARGET_24} ${FOCUS_RING}`}
        onClick={(event) => event.stopPropagation()}
      >
        +{viewers.length}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label={label}
        // Bounded like the dropdown menus: a long roster scrolls instead of running off the window.
        className="max-h-[var(--radix-popover-content-available-height)] w-52 overflow-y-auto p-1 scrollbar-monaco"
      >
        <ul className="flex flex-col">
          {viewers.map((viewer) => (
            <li key={viewer.userId}>
              <UserCard
                userId={viewer.userId}
                sessionId={sessionId}
                // The same trust presentation as the three visible faces: a person's verification does
                // not change with their position in the roster.
                label={t(
                  relayScoped && viewer.verified !== true
                    ? "session.profile.openCardUnverifiedAria"
                    : "session.profile.openCardAria",
                  { name: viewer.name },
                )}
                className="flex w-full items-center gap-2 rounded px-2 py-1 hover:bg-accent"
              >
                <Avatar
                  userId={viewer.userId}
                  name={viewer.name}
                  {...(viewer.avatar === undefined ? {} : { avatar: viewer.avatar })}
                  size={20}
                  {...(fetchImpl === undefined ? {} : { fetchImpl })}
                  className={cn(
                    viewer.role === "owner" && "ring-1 ring-warn",
                    viewer.role === "observer" && "opacity-60",
                    relayScoped && viewer.verified !== true && "grayscale",
                  )}
                />
                {/* Named in text here, unlike the header, because a list has the room the strip
                    never did -- and it is what makes this reachable by sight as well as by label. */}
                <span className="truncate text-xs">{viewer.name}</span>
              </UserCard>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

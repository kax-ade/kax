/**
 * A message with `@name` runs drawn as links.
 *
 * The rules this renders are in `mentions.ts` and are tested there without React. What lives here is
 * only the part that needs the store: *who this client can currently name*, which is what decides
 * whether a mention is a link, a departed colleague, or somebody from another relay entirely.
 */

import { useMemo } from "react";
import type { MentionRef } from "@cadre/protocol";
import { useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { UserCard } from "../UserCard.js";
import { segmentMessage, type MentionContext } from "./mentions.js";
import { LinkedPaths } from "./fileLinks.js";

/**
 * Everyone this client can put a **current** name to, and the relay whose namespace they live in.
 *
 * The directory is `knownUsers`, which accumulates: presence tops it up on every roster, and a
 * fetched workspace roster can be folded in with `rememberUsers`. Accumulating matters here more
 * than freshness does — this hook answers "who is `u-2`" for a message written an hour ago, so a
 * directory that forgot somebody the moment they detached would make an old mention un-nameable
 * exactly when the reader scrolls back to it.
 *
 * `relayUrl` is `undefined` for a direct daemon connection, and that absence is **meaningful rather
 * than missing**: a daemon-local mention seen over a direct connection is local, and the very same
 * mention seen through a relay is foreign. `resolveMention` treats both-absent as a match.
 */
export function useMentionContext(): MentionContext {
  const directory = useSessionState((s) => s.knownUsers);
  const servers = useSessionState((s) => s.servers);
  const activeContextId = useSessionState((s) => s.active.contextId);
  const relayUrl = useMemo(
    () => servers.find((server) => server.serverId === activeContextId)?.relayUrl,
    [servers, activeContextId],
  );
  return useMemo(() => ({ relayUrl, directory }), [relayUrl, directory]);
}

/**
 * One mention, as a link or as an explanation of why it is not one.
 *
 * Every state is clickable. A reader who cannot tell *why* a name is grey has been told less than one
 * who can click it and read "this person is not in this relay" — and the card is the only surface
 * with room for that sentence.
 */
function Mention({
  text,
  state,
  userId,
  name,
  title,
}: {
  text: string;
  state: "linked" | "departed" | "foreign";
  userId: string;
  /**
   * The name to show if the card cannot resolve this id itself.
   *
   * Carried because the profile otherwise headed an unresolvable person with their raw `userId` while
   * saying underneath that "only the name they were mentioned under is known" -- the heading and the
   * sentence contradicting each other, when the snapshot name is the one thing that *is* known.
   */
  name: string;
  title: string;
}) {
  return (
    <UserCard
      userId={userId}
      fallbackName={name}
      // The state sentence does both jobs: it names the person *and* says what clicking does
      // ("Bea - open profile", "Someone Else is not in this relay - open profile"). Kept as `title`
      // as well, because a sighted reader hovering a greyed name would otherwise have no way to
      // learn why it is grey short of clicking it -- which the pre-card link did tell them.
      label={title}
      title={title}
      /* `-my-0.5 py-0.5` keeps the inline box from growing the line height: a trigger inside a
         paragraph of prose must not re-space the paragraph.

         **No horizontal padding**, deliberately. It read as a double space in every rendered
         message -- `@Bea  and  @Dev Ops` -- because the text run following a mention begins with the
         space the writer typed, and the padding added a second one. A link in prose is spaced by the
         prose; only the vertical box needs correcting. */
      className={cn(
        "-my-0.5 rounded py-0.5 font-medium underline decoration-dotted underline-offset-2",
        // Told apart by the dashed underline, not faded: opacity took the text (and its focus ring)
        // to 2.9:1 inside a primary bubble.
        state === "linked" ? "text-inherit hover:decoration-solid" : "text-inherit decoration-dashed",
      )}
    >
      {text}
    </UserCard>
  );
}

export function MentionedText({
  text,
  mentions,
}: {
  text: string;
  mentions: readonly MentionRef[] | undefined;
}) {
  const t = useT();
  const context = useMentionContext();
  const segments = useMemo(() => segmentMessage(text, mentions, context), [text, mentions, context]);

  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === "text" ? (
          // A held turn is drawn as plain text rather than markdown (see `parts.tsx`), so the file
          // paths in it are linked here instead of by `remarkFilePaths`. Only the runs *between*
          // mentions are offered: a path cannot overlap a mention, whose span is fixed by the
          // protocol, and searching inside one would be a second claim on the same characters.
          // An index key: segments are positional by nature.
          <LinkedPaths key={index} text={segment.text} />
        ) : (
          <Mention
            key={index}
            text={segment.text}
            state={segment.resolution.state}
            userId={segment.resolution.userId}
            name={segment.resolution.display}
            title={
              segment.resolution.state === "foreign"
                ? t("session.mentions.foreignTitle", { name: segment.resolution.display })
                : segment.resolution.state === "departed"
                  ? t("session.mentions.departedTitle", { name: segment.resolution.display })
                  : t("session.mentions.linkedTitle", { name: segment.resolution.display })
            }
          />
        ),
      )}
    </>
  );
}

/**
 * The notice on a turn the agent never received.
 *
 * Separate from the bubble's own styling on purpose: the fact that matters is not "this message
 * mentions somebody" — a reader can see the `@` — but "the model has not been told this", which is
 * invisible and changes how the rest of the conversation should be read.
 */
export function HeldNotice() {
  const t = useT();
  return (
    <p className="px-1 text-xs italic text-muted-foreground">{t("session.mentions.heldNotice")}</p>
  );
}

/**
 * Who can be named in a session.
 *
 * Split out from the picker UI because the menu, the tests and any future surface all need the same
 * answer, and two lists that drift apart would let somebody be offered in one place and not another.
 *
 * No `relayUrl` here, deliberately. It belongs on the *mention* once one is made
 * (`mentionDraft.resolveDraftMentions` stamps it) rather than on a candidate: a candidate is
 * somebody this client can see right now, and the relay that minted their id is a fact about the
 * message, not about the offer.
 */

import { useEffect } from "react";
import { useController, useSessionState } from "../../react/context.js";
import type { MentionCandidate } from "./mentionQuery.js";

/**
 * Who can be named in this session, online first.
 *
 * The union the design calls for (D2): everybody attached right now, plus everybody the directory
 * knows. `knownUsers` is what makes an **offline** colleague appear at all, and that is the case the
 * feature exists for — you @ somebody precisely because they are not watching.
 *
 * # The reader is included, and labelled `(You)`
 *
 * They used to be excluded, on the reasoning that mentioning yourself "badges nobody and holds your
 * own message back… a way to write a note but not a thing to offer in a list of people to ask for
 * help". Both halves of that are still true of the daemon's behaviour — they were checked rather
 * than assumed — but they describe a *usable* outcome rather than a broken one:
 *
 * - `State::may_be_mentioned` authorises the sender through their own attached connection, so the
 *   mention is honoured rather than dropped.
 * - `mentions::is_held` therefore withholds the message from the agent, and the next message naming
 *   nobody carries it in.
 * - `Session::bump_pending` skips the sender explicitly, so no badge is minted — and its comment
 *   says why: "a badge you can never clear by replying (you just did) would be permanent".
 *
 * Taken together that is a **note to yourself in the conversation, which the agent does not read** —
 * which is worth offering, and is what every chat application does with your own name. What it is
 * not is an ordinary message, so the row says `(You)` rather than online/offline: the label is the
 * warning that this row behaves differently from its neighbours.
 *
 * Self sorts first, ahead of the online/offline split. A list you are in should start with you.
 */
export function useMentionCandidates(sessionId: string): MentionCandidate[] {
  const presence = useSessionState((s) => s.presence);
  const knownUsers = useSessionState((s) => s.knownUsers);
  const me = useSessionState((s) => s.userId);
  const controller = useController();
  const workspaceId = useSessionState((s) => s.active.workspaceId);

  /*
    Ask for the roster, so an **offline** colleague is offerable.

    `knownUsers` is otherwise filled only by presence, which meant a freshly started app could offer
    nobody but the people already attached -- the exact opposite of what @-mentions are for, and the
    bug this fixes: somebody who had simply not been seen since launch vanished from the list.

    Idempotent per workspace inside the controller, so the twenty chats a reader opens do not become
    twenty reads of one unchanging list.
  */
  useEffect(() => {
    void controller.ensureDirectory();
  }, [controller, workspaceId]);

  return buildMentionCandidates(presence.get(sessionId) ?? [], knownUsers.values(), me);
}

/**
 * The list itself, with no store behind it.
 *
 * Pure so the ordering and the `(You)` rule are reachable from a test that mounts nothing — the
 * split `crates/cadre-daemon/src/mentions.rs` documents ("the pure half … so every rule below is
 * reachable from a unit test that needs no daemon"). The hook above is then only the wiring.
 */
export function buildMentionCandidates(
  viewers: readonly { userId: string; name: string }[],
  known: Iterable<{ userId: string; name: string }>,
  me: string,
): MentionCandidate[] {
  const online = new Set(viewers.map((viewer) => viewer.userId));
  const out: MentionCandidate[] = [];
  /*
    **One row per person, however many connections they hold.** Presence is per *viewer*, so one
    human attached from a desktop app and a browser tab appears twice under a single `userId` — and
    the reader is the likeliest person to be, which is why this only became reachable when the
    reader stopped being skipped. Two rows would mean duplicate React keys, two `option` ids that
    `aria-activedescendant` cannot tell apart, and a name that looks like two different people.
  */
  const seen = new Set<string>();
  for (const viewer of viewers) {
    if (seen.has(viewer.userId)) continue;
    seen.add(viewer.userId);
    out.push({
      userId: viewer.userId,
      name: viewer.name,
      online: true,
      ...(viewer.userId === me ? { self: true } : {}),
    });
  }
  for (const entry of known) {
    if (online.has(entry.userId) || seen.has(entry.userId)) continue;
    seen.add(entry.userId);
    out.push({
      userId: entry.userId,
      name: entry.name,
      online: false,
      ...(entry.userId === me ? { self: true } : {}),
    });
  }
  /*
    Self first, then online, then by name — so the list does not reorder itself as people come and
    go mid-click.

    **`self` is read from the entry rather than compared against `me` again**, which is not the same
    thing once a reader is attached from two clients: both connections carry one `userId`, so
    presence can legitimately hold the reader twice, and a comparison here would sort two rows to
    the front while the row *renderer* labelled both. Reading the flag keeps the two in step
    whatever presence contains.
  */
  return out.sort((a, b) => {
    if ((a.self ?? false) !== (b.self ?? false)) return a.self === true ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

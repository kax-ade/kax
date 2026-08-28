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
 * The reader is excluded. Mentioning yourself badges nobody and holds your own message back, which
 * is a way to write a note but not a thing to offer in a list of people to ask for help.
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

  const online = new Set((presence.get(sessionId) ?? []).map((viewer) => viewer.userId));
  const out: MentionCandidate[] = [];
  for (const viewer of presence.get(sessionId) ?? []) {
    if (viewer.userId === me) continue;
    out.push({ userId: viewer.userId, name: viewer.name, online: true });
  }
  for (const known of knownUsers.values()) {
    if (known.userId === me || online.has(known.userId)) continue;
    out.push({ userId: known.userId, name: known.name, online: false });
  }
  // Online first, then by name, so the list does not reorder itself as people come and go mid-click.
  return out.sort((a, b) =>
    a.online === b.online ? a.name.localeCompare(b.name) : a.online ? -1 : 1,
  );
}

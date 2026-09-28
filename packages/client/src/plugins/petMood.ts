/**
 * What the Desktop Pet should feel about one session, from facts the client already holds. Pure,
 * so the mapping is testable without a frame or a store; `desktopPetBridge.ts` turns it into words.
 */

import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import type { PetMood } from "@cadre/desktop-pet-plugin/contract";
import { permissionBarState } from "../components/permissionBar.js";
import { sessionActivity, type ActivityVerb } from "../components/transcript/activity.js";
import { isSubagentEvent } from "../store/subagents.js";

export interface PetMoodSource {
  session: Pick<SessionSummary, "status" | "state"> | undefined;
  /** The machine's roster liveness; `undefined` when nobody has said. */
  online: boolean | undefined;
  events: readonly SessionEventMsg[];
}

export interface PetMoodResult {
  mood: PetMood;
  /** With `working`: what the agent is doing, straight from the activity strip's classifier. */
  verb?: ActivityVerb;
  target?: string;
}

export function petMood({ session, online, events }: PetMoodSource): PetMoodResult {
  // No conversation to watch, or one whose process is gone: nothing will happen until someone wakes it.
  if (session === undefined || online === false || session.state === "dead" || session.status === "ended") {
    return { mood: "sleeping" };
  }
  if (session.status === "error") return { mood: "error" };
  // An unanswered request blocks the agent whatever the turn's own state says, and a daemon older
  // than `state_update(requires_action)` still sends the request itself -- so it is checked first.
  const permission = permissionBarState(events);
  if (permission.pending !== undefined && permission.resolution === undefined && permission.withdrawal === undefined) {
    return { mood: "waiting" };
  }
  const activity = sessionActivity(events);
  if (activity.kind === "requires_action") return { mood: "waiting" };
  if (activity.kind === "running") {
    return activity.verb === "thinking"
      ? { mood: "thinking" }
      : { mood: "working", verb: activity.verb, target: activity.target };
  }
  // The session's own last word: a subagent's error is not this session failing (#1033).
  let last: (typeof events)[number] | undefined;
  for (let i = events.length - 1; i >= 0 && last === undefined; i -= 1) {
    if (!isSubagentEvent(events[i]!)) last = events[i];
  }
  if (last?.event.kind === "error") return { mood: "error" };
  return { mood: "idle" };
}

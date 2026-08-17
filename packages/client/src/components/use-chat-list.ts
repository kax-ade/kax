import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../react/context.js";
import { buildChatListModel, type ChatListModel } from "./session-list.js";

/**
 * The one model both the project switcher and the chat list read, so the dropdown can never offer
 * a project the list below it would not fill.
 */
export function useChatListModel(): ChatListModel {
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const transcripts = useSessionState((s) => s.transcripts);
  // Which held events are witnesses to activity, which is what the row order is sorted on; see
  // `lastActivityAt`.
  const liveEventAt = useSessionState((s) => s.liveEventAt);
  const activeKey = useSessionState((s) => s.activeProjectKey);
  // Present only in a relay context, where it - not `projects` - is what names a project; see
  // `buildChatListModel`.
  const org = useSessionState((s) => s.org);
  const workspaceId = useSessionState((s) => s.active.workspaceId);
  return useMemo(
    () => buildChatListModel({ machines, sessions, projects, transcripts, liveEventAt, activeKey, org, workspaceId }),
    [machines, sessions, projects, transcripts, liveEventAt, activeKey, org, workspaceId],
  );
}

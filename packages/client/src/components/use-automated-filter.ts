import { useMemo } from "react";
import { useSessionState } from "../react/context.js";
import { automatedFilterOf, type AutomatedFilter } from "../store/automated.js";

/**
 * {@link automatedFilterOf} for a component, with an identity that changes only when the answer
 * can: the three inputs are selected one by one, so a transcript line does not rebuild the list.
 */
export function useAutomatedFilter(): AutomatedFilter {
  const showAutomatedSessions = useSessionState((s) => s.showAutomatedSessions);
  const revealedSessions = useSessionState((s) => s.revealedSessions);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  return useMemo(
    () => automatedFilterOf({ showAutomatedSessions, revealedSessions, activeSessionId }),
    [showAutomatedSessions, revealedSessions, activeSessionId],
  );
}

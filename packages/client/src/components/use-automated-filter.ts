import { useMemo } from "react";
import { useSessionState } from "../react/context.js";
import { automatedFilterOf, type AutomatedFilter } from "../store/automated.js";

/**
 * {@link automatedFilterOf} for a component, with an identity that changes only when the answer
 * can, so a transcript line or selection change does not rebuild the list.
 */
export function useAutomatedFilter(): AutomatedFilter {
  const showAutomatedSessions = useSessionState((s) => s.showAutomatedSessions);
  return useMemo(
    () => automatedFilterOf({ showAutomatedSessions }),
    [showAutomatedSessions],
  );
}

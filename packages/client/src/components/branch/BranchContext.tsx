import { createContext, useContext } from "react";
import type { BranchSide } from "@cadre/protocol";

/**
 * What a message's Branch button asks for (#1027). The transcript knows the message; the pane that
 * mounted it knows the two event arrays the message's `seq` has to be resolved against, and owns the
 * dialog — so the button hands over what it knows and the pane does the rest.
 */
export interface BranchIntent {
  /** The transcript message id (`${sessionId}:${seq}:${partIndex}`). Absent: the latest message. */
  messageId?: string;
  rewind?: boolean;
  side?: BranchSide;
  /** A user message's text, pre-filled as the follow-up — branching there means "edit and resend". */
  prefill?: string;
}

/** `undefined` where nothing can branch (an archive, a scenario without a pane): no button is drawn. */
export const BranchContext = createContext<((intent: BranchIntent) => void) | undefined>(undefined);

export function useBranchAction(): ((intent: BranchIntent) => void) | undefined {
  return useContext(BranchContext);
}

export const RewindContext = createContext<((intent: BranchIntent) => void) | undefined>(undefined);
export function useRewindAction(): ((intent: BranchIntent) => void) | undefined { return useContext(RewindContext); }

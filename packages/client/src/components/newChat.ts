import { useCallback } from "react";
import { useStoreApi } from "../react/context.js";
import { openDraftPane } from "../workbench/openDraft.js";

/**
 * Starting a chat, as one function.
 *
 * The `+` spent one release on the CHATS heading, where "which machine" had to be *inferred* from
 * four ordered rules because that row names none. It is back on the machine row, so the question is
 * answered by which row's button you pressed and `newChatTarget` is deleted rather than kept for a
 * caller that no longer exists (design 2026-08-28). This module stays a module because the machine
 * row's `+` is not the only caller: enrolment opens a draft the moment the relay mints an id.
 *
 * What it does not own is *the folder*. `DraftPanel` already reopens on `lastFolders[machineId]`,
 * the last folder used on that machine, so a target is all any caller has to supply.
 */

/**
 * Create this machine's draft, or focus the one it already has.
 *
 * **It never creates a second draft.** One per machine (D5), so a machine that already has one is
 * *focused* rather than reset -- which is what makes this safe to invoke twice, and what stops a
 * stray click discarding a message somebody was in the middle of writing.
 *
 * The store is read at call time rather than closed over, for the reason `useMachineSessionView`
 * gives: it keeps the callback stable, so a menu does not get a new handler every time some
 * unrelated draft changes, and it cannot act on a `drafts` map that went stale between render and
 * click -- which here would mean resetting a draft somebody had just started typing into.
 */
export function useOpenNewChat(): (machineId: string) => void {
  const store = useStoreApi();
  return useCallback(
    (machineId: string) => {
      const state = store.getState();
      // Only when there is none. `setDraft` with an empty patch would merge nothing but still
      // rewrite the settings document, and - more to the point - "create or focus" has to be
      // *visibly* idempotent, which a store write on every click is not.
      if (state.drafts[machineId] === undefined) state.setDraft(machineId, {});
      void openDraftPane(machineId);
    },
    [store],
  );
}

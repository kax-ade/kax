import { useCallback } from "react";
import type { Vendor } from "@cadre/protocol";
import { useStoreApi } from "../react/context.js";
import { openDraftPane } from "../workbench/openDraft.js";
import { closeWorkspacePage } from "./workspacePages/route.js";

/**
 * Starting a chat, as one function.
 *
 * The `+` spent one release on the CHATS heading, where "which machine" had to be *inferred* from
 * four ordered rules because that row names none. It is back on the machine row, so the question is
 * answered by which row's button you pressed and `newChatTarget` is deleted rather than kept for a
 * caller that no longer exists (design 2026-08-28). This module stays a module because the machine
 * row's `+` is not the only caller: enrolment opens a draft the moment the relay mints an id.
 *
 * The folder is **optional** and stays that way. `DraftPanel` defaults to the last location
 * successfully used in this workspace on that machine, so a machine is all a caller has to supply -- which is what
 * the `+` beside the machine switcher does. A caller that knows better may say so: the `+` on a
 * project heading means "a chat *here*", and passing the folder is what makes it mean that rather
 * than reopening wherever the reader happened to be last.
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
export function useOpenNewChat(): (machineId: string, path?: string, projectKey?: string, vendor?: Vendor) => void {
  const store = useStoreApi();
  return useCallback(
    (machineId: string, path?: string, projectKey?: string, vendor?: Vendor) => {
      const state = store.getState();
      // Only when there is none. `setDraft` with an empty patch would merge nothing but still
      // rewrite the settings document, and - more to the point - "create or focus" has to be
      // *visibly* idempotent, which a store write on every click is not.
      //
      // **The folder is only ever seeded on creation.** A machine that already has a draft is
      // focused rather than reset, and overwriting its path from a heading the reader happened to
      // press would move a half-written message into another folder behind their back -- the same
      // reason this never resets the text.
      if (state.drafts[machineId] === undefined) {
        state.setDraft(machineId, { path, projectKey, ...(vendor === undefined ? {} : { vendor }) });
      }
      closeWorkspacePage();
      void openDraftPane(machineId, { replace: true });
    },
    [store],
  );
}

/**
 * How an unsent chat gets a tab, without becoming a second kind of editor.
 *
 * A draft is not a session, so the obvious move -- a `cadre.draftEditor` type with its own input
 * class, resolver entry and serializer -- would duplicate every line of `panes.tsx`'s editor
 * registration for a pane that holds one textarea. The *cheap* move is the one taken here: a draft
 * rides the session editor under a **namespaced synthetic id**, and `panes.tsx` branches on the shape
 * of that id when it decides what to render inside the pane. Tab de-duplication, layout persistence
 * and reopen-closed-editor then all work for free, because to the workbench a draft tab is a session
 * tab whose id happens to be `draft:<machineId>`.
 *
 * Two properties make that safe rather than a hack:
 *
 * - **The prefix cannot collide with a session id.** Session ids are minted by the daemon as
 *   `s-<uuid>`/vendor ids and never contain a colon; `PENDING_LOCAL_MACHINE_ID` uses the same trick
 *   for the same reason. So `draftPaneMachineId` is a total function on real session ids: it answers
 *   `undefined` for every one of them.
 * - **A draft id never reaches the wire.** `Controller.openSession` refuses to attach one and
 *   nothing puts one in `activeSessionId`, so the daemon is never asked about a session that does
 *   not exist -- which matters because an orphan error on an unknown session is exactly what the
 *   spawn-refusal correlation in `controller.ts` reads as a refused spawn.
 *
 * No imports on purpose: `panes.tsx`, `sessionLabels.ts`, the chat list and the draft panel itself
 * all need these three lines, and a leaf module is what keeps that from becoming a cycle.
 */

/**
 * The namespace. A colon, because relay and daemon ids never carry one -- see the module comment.
 */
export const DRAFT_PANE_PREFIX = "draft:";

/** The pane id for a machine's draft. One draft per machine (design 2026-08-21 §2 D5), so one id. */
export function draftPaneId(machineId: string): string {
  return `${DRAFT_PANE_PREFIX}${machineId}`;
}

/**
 * Which machine's draft a pane id names, or `undefined` when it names a session.
 *
 * An empty machine id is rejected rather than returned as `""`: `draft:` alone would otherwise
 * address a draft keyed by nothing, and every caller would then have to re-check.
 */
export function draftPaneMachineId(paneId: string): string | undefined {
  if (!paneId.startsWith(DRAFT_PANE_PREFIX)) return undefined;
  const machineId = paneId.slice(DRAFT_PANE_PREFIX.length);
  return machineId === "" ? undefined : machineId;
}

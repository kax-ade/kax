/**
 * Keeping tab titles correct without putting them on the hot path.
 *
 * Split out of `AppShell` for the reason `sessionEditorInput.ts` is split out of
 * `panes.tsx`: the wiring is three lines of React and the *policy* - when a label
 * may have changed - is the part that broke, so it lives somewhere a unit test can
 * reach without a workbench.
 *
 * The defect this exists to prevent: the label source used to close over a state
 * snapshot, which meant it went stale the instant anything changed, which meant it
 * had to be re-pushed on every store notification - and re-pushing refreshes every
 * open tab. Since `store.subscribe` fires for every transcript line, a streaming
 * session refreshed every tab's title per token, synchronously inside the socket's
 * message handler. Reading the store at call time instead lets the source be
 * installed once and refreshed only when a title could actually differ.
 */

import type { StoreApi } from "zustand";
import type { SessionEventMsg } from "@cadre/protocol";

import type { SessionState } from "../store/store.js";
import type { LabelSource } from "../workbench/panes.js";
import type { ShellLabelSource } from "../workbench/shellPane.js";
import { draftPaneMachineId } from "../workbench/draftPane.js";
import { t } from "../i18n/index.js";
import { sessionTitle } from "./session-list.js";
import { agentBoard, type AgentBoard } from "./transcript/board.js";

/** Only the two halves of the store this needs, so a test can pass a real store. */
type LabelStore = Pick<StoreApi<SessionState>, "getState" | "subscribe">;

/**
 * A draft's name: the tab's label, and in buddy mode the header that takes the tab's place.
 *
 * Named after the machine, because that is the only thing that tells two drafts apart - one per
 * machine is the whole model (D5) - or after the vendor for a provider fork. One function for both
 * readers, so the hidden tab and the visible header cannot come to say different things.
 */
export function draftLabel(
  state: Pick<SessionState, "forkDrafts" | "machines">,
  draftMachineId: string,
): string {
  const fork = state.forkDrafts[draftMachineId];
  if (fork !== undefined) return t("session.providerFork.draftTitle", { vendor: fork.vendor });
  const machine = state.machines.get(draftMachineId);
  return t("spawn.draft.tabTitle", { machine: machine?.name ?? draftMachineId });
}

/** Boards by transcript array, for the shell label source. Weak, so a replaced array is forgotten. */
const boards = new WeakMap<readonly SessionEventMsg[], AgentBoard>();

/**
 * The two maps a tab title is derived from.
 *
 * Identity is a sound guard because `patchContext` copies a context map only when a
 * mutation reaches for it, and `projectActive` passes the active context's maps
 * through by reference. So an unrelated write - a connection state, the active
 * session id - leaves both identities alone.
 *
 * The one case where identity churns is an active scope pointing at no context:
 * `projectActive` then returns fresh empty maps per call. That state has no
 * sessions and no session tabs, so the refresh it lets through iterates nothing.
 */
function labelInputs(state: SessionState): { sessions: unknown; transcripts: unknown } {
  return { sessions: state.sessions, transcripts: state.transcripts };
}

/**
 * Install the tab-title source and keep it refreshed. Returns the unsubscribe.
 *
 * `install` is `setSessionLabelSource` and `refresh` is `refreshSessionLabels`;
 * they are injected rather than imported so this module never reaches the
 * workbench, matching how `panes.tsx` never reaches the store.
 */
export function watchSessionLabels(
  store: LabelStore,
  install: (source: LabelSource) => void,
  refresh: () => void,
  /** `setShellLabelSource`: a shell tab is titled from its row in the parent's transcript. */
  installShell?: (source: ShellLabelSource) => void,
): () => void {
  installShell?.((ref) => {
    const state = store.getState();
    const events = state.transcripts.get(ref.sessionId);
    if (events === undefined) return undefined;
    // The board is derived once per transcript array and remembered by identity: the store hands
    // out a new array per event, so this is at most one pass per event per open shell tab, and
    // zero when only some other session changed.
    let board = boards.get(events);
    if (board === undefined) {
      board = agentBoard(events);
      boards.set(events, board);
    }
    const row = board.shells.find((candidate) => candidate.taskId === ref.taskId);
    return row === undefined ? undefined : t("session.shells.paneTitle", { title: row.label });
  });
  install((sessionId) => {
    // Read at call time, not captured. See the module comment: a snapshot here is
    // what forced a re-push - and therefore a full label refresh - per notification.
    const state = store.getState();
    /**
     * A draft tab, which is not a session and has no title to derive. See {@link draftLabel}. The
     * label is static, which is what makes it safe that `labelInputs` below does not watch
     * `machines` or `drafts`: nothing about a draft can change what this string says.
     */
    const draftMachineId = draftPaneMachineId(sessionId);
    if (draftMachineId !== undefined) return draftLabel(state, draftMachineId);
    const session = state.sessions.get(sessionId);
    return session ? sessionTitle(session, state.transcripts) : undefined;
  });

  let last = labelInputs(store.getState());
  return store.subscribe(() => {
    const next = labelInputs(store.getState());
    if (next.sessions === last.sessions && next.transcripts === last.transcripts) return;
    last = next;
    refresh();
  });
}

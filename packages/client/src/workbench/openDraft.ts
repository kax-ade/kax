import { draftPaneId } from "./draftPane.js";
import { reportWorkbenchProblem } from "./problems.js";

/**
 * A surface that shows drafts **instead of** the workbench's editor area.
 *
 * The mobile shell (`src/mobile/`) has no workbench at all, so the lazy `panes.js` import below
 * would load VS Code into a phone just to fail to find an editor part. A shell that hosts drafts
 * itself registers here, and every caller of {@link openDraftPane} / {@link closeDraftPane} -- the
 * chat list, the new-chat hook, the controller retiring a sent draft -- reaches it unchanged.
 *
 * One surface per page, because there is one shell per page. Unset means the workbench, which is
 * what every desktop window and every existing test gets.
 */
export interface DraftSurface {
  open(machineId: string): void | Promise<void>;
  close(machineId: string): void | Promise<void>;
}

let surface: DraftSurface | undefined;

/** Register the page's draft surface; returns the unregister. */
export function setDraftSurface(next: DraftSurface | undefined): () => void {
  surface = next;
  return () => {
    if (surface === next) surface = undefined;
  };
}

/**
 * Put a machine's draft chat on screen, in the editor area.
 *
 * `openSessionEditor` under a synthetic id (see {@link draftPaneId}), so a draft tab de-duplicates,
 * persists across a reload and reopens with Ctrl+Shift+T exactly as a session tab does. Opening the
 * same machine's draft twice **focuses** the tab that is already there rather than adding a second,
 * which is what makes `+` a "create or focus" and not a reset (design 2026-08-21 §2 D5).
 *
 * ## Why the import is dynamic
 *
 * `panes.tsx` reaches into `@codingame/monaco-vscode-api` at module load. The `+` lives in the chat
 * list, which is rendered by several jsdom unit suites (`sidebar-panes.test.tsx` among them) that have
 * no business loading the workbench - so a static import here would drag VS Code into the sidebar's
 * tests and into every module that imports the sidebar. Deferring it to the click keeps the sidebar a
 * plain React tree, and costs one already-resolved module lookup on a path a human is driving.
 *
 * Rejections are reported rather than swallowed, for the reason `AppShell` reports the same class of
 * failure: the reader pressed `+`, no tab appeared, and nothing else on screen would say why.
 */
export async function openDraftPane(machineId: string, options: { replace?: boolean } = {}): Promise<void> {
  try {
    if (surface) {
      await surface.open(machineId);
      return;
    }
    const { initSessionPanes } = await import("./panes.js");
    await (await initSessionPanes()).openSession(draftPaneId(machineId), undefined, options.replace);
  } catch (error) {
    reportWorkbenchProblem("Could not open the new chat", error);
  }
}

/**
 * Close a draft's tab, once the draft is gone for good.
 *
 * Two callers' worth of one behaviour: the reader discarded it, or the spawn it started reported
 * `created` and the controller retired it. Either way the tab now holds nothing, and a tab that
 * re-mints an empty draft to have something to show is the defect this exists to avoid.
 *
 * A failure is **not** reported. Unlike the open, nothing the reader asked for is missing if this does
 * not happen -- worst case a tab stays on screen holding a blank draft, which is what `+` produces
 * anyway -- and a workbench problem raised for it would be noise on a path the reader has already
 * moved on from.
 */
export async function closeDraftPane(machineId: string): Promise<void> {
  try {
    if (surface) {
      await surface.close(machineId);
      return;
    }
    const { closeSessionEditor } = await import("./panes.js");
    await closeSessionEditor(draftPaneId(machineId));
  } catch {
    // See above.
  }
}

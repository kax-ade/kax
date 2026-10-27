import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { useSessionState } from "../../react/context.js";
import { DraftTitleBar } from "./DraftTitleBar.js";

/**
 * A draft's pane: the draft, and in buddy mode its {@link DraftTitleBar}.
 *
 * Hoisted into the strip the tab used to fill when the pane could claim it (`headerSlot`), and drawn
 * **inline** when it could not - the fallback `SessionPanel` already has for its own header. Buddy
 * mode hides the draft's tab whatever happens to the slot (`styles.css`), and the close-chat shortcut
 * deliberately skips drafts (`AppShell`'s `chatEditorActive`), so without the inline copy a draft
 * whose strip was missing or being rebuilt would have no discard at all. Workbench mode keeps the tab
 * and wants neither.
 *
 * Out of `panes.tsx` so a jsdom test can reach it without loading the workbench.
 */
export function DraftPaneBody({ draftMachineId, headerSlot, onClose, panel }: {
  draftMachineId: string;
  headerSlot: HTMLElement | undefined;
  onClose: () => void;
  /** `DraftPanel` or `ForkDraftPanel`, chosen by the caller. */
  panel: ReactNode;
}) {
  const buddy = useSessionState((s) => s.layoutMode === "buddy");
  if (headerSlot !== undefined) {
    return <>{createPortal(<DraftTitleBar machineId={draftMachineId} onClose={onClose} hoisted />, headerSlot)}{panel}</>;
  }
  const titleBar = <DraftTitleBar machineId={draftMachineId} onClose={onClose} />;
  if (!buddy) return <>{panel}</>;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {titleBar}
      <div className="min-h-0 flex-1">{panel}</div>
    </div>
  );
}

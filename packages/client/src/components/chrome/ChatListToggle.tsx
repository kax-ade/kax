import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { useSessionState, useStoreApi } from "../../react/context.js";
import { cn } from "../../lib/utils.js";
import { describeCombo } from "../SessionHeader.js";
import { toggleSessionSidebar } from "../sessionSidebarToggle.js";
import { FOCUS_RING } from "../ui/focus.js";
import { Tooltip } from "../ui/tooltip.js";

/**
 * Hide or show the chat list (frameless design, 2026-10-27, §6.1).
 *
 * There is exactly one on screen, and it sits where the column's edge is: **beside the machine
 * selector** while the list is shown (`placement="sidebar"`), and **at the start of the leftmost
 * editor strip** while it is hidden (`placement="strip"`, lent by `ChromeSlots`), left of the
 * session title in buddy mode or of the first tab in workbench mode. It left the rail because the
 * rail can now auto-hide too, and a toggle for one column parked on another column that may itself
 * be gone is a toggle nobody finds.
 *
 * `data-session-sidebar-toggle` carries the placement, so `sessionSidebarToggle.ts` can hand focus
 * from one to the other as the column hides and comes back.
 */
export function ChatListToggle({ placement, className }: { placement: "sidebar" | "strip"; className?: string }) {
  const t = useT();
  const store = useStoreApi();
  const hidden = useSessionState((s) => s.sessionSidebarHidden);
  const chord = useSessionState((s) => s.keybindings.toggleSidebar);
  const title = t(hidden ? "project.workspaceRail.showSidebarTitle" : "project.workspaceRail.hideSidebarTitle");
  return (
    <Tooltip label={`${title} (${describeCombo(chord)})`} side="bottom">
      <button
        type="button"
        aria-label={t(hidden ? "project.workspaceRail.showSidebarAria" : "project.workspaceRail.hideSidebarAria")}
        data-session-sidebar-toggle={placement}
        // Not a drag spacer, and not VS Code's group either: a press here is this button's alone.
        onMouseDown={(event) => event.stopPropagation()}
        className={cn(
          "flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
          FOCUS_RING,
          className,
        )}
        // Through the chord's own path: on macOS WebKit a click does not focus this button, so focus
        // inside the column would otherwise fall to the body when it is hidden.
        onClick={() => toggleSessionSidebar(store)}
      >
        {hidden ? <PanelLeftOpen className="h-4 w-4" aria-hidden /> : <PanelLeftClose className="h-4 w-4" aria-hidden />}
      </button>
    </Tooltip>
  );
}

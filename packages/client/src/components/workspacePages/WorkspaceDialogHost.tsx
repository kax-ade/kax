/**
 * Search, the Plugin Store and Settings, as dialogs over the editor area.
 *
 * They were pages in the editor column (`WorkspacePageHost`) and are modals now, so the page or
 * conversation under them stays exactly where it was. The body is the same component each page
 * rendered; only the frame changed. One dialog at a time, from the slot in `route.ts`.
 *
 * Two ways out besides the `x` and Escape, and they are the page host's for the same reasons:
 *
 * - **the active session changing** - for example, opening a search hit - closes
 *   it, since the reader asked to go to that conversation and a dialog left up would cover it;
 * - `closeWorkspacePage`, which every "go to this conversation" path already calls, closes it too.
 */

import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { useT, type MessageKey } from "../../i18n/index.js";
import { useSessionState } from "../../react/context.js";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog.js";
import { Button } from "../ui/button.js";
import { closeWorkspaceDialog, useWorkspaceDialog, type WorkspaceDialogId } from "./route.js";
import { PluginStorePage } from "./PluginStorePage.js";
import { SearchPage } from "./SearchPage.js";
import { WorkspaceSettingsPage } from "./WorkspaceSettingsPage.js";
import { ProjectSettingsPage } from "../project/ProjectSettingsPage.js";
import { SETTINGS_DIALOG_SIZE } from "../settings/dialogSize.js";
import { cn } from "../../lib/utils.js";

const TITLES: Record<WorkspaceDialogId, MessageKey> = {
  settings: "workspace.page.settingsTitle",
  search: "workspace.page.searchTitle",
  plugins: "workspace.page.pluginsTitle",
};

export function WorkspaceDialogHost() {
  const t = useT();
  const dialog = useWorkspaceDialog();
  const setupActive = useSessionState((s) => s.quickSetupActive);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const contextId = useSessionState((s) => s.active.contextId);
  const workspaceId = useSessionState((s) => s.active.workspaceId);
  const lastScope = useRef({ contextId, workspaceId });
  const scopeChanged = lastScope.current.contextId !== contextId || lastScope.current.workspaceId !== workspaceId;
  useEffect(() => {
    const previous = lastScope.current;
    lastScope.current = { contextId, workspaceId };
    if ((previous.contextId !== contextId || previous.workspaceId !== workspaceId) && dialog?.page === "project") {
      closeWorkspaceDialog();
    }
  }, [contextId, workspaceId, dialog]);

  /*
    Close when the reader goes to a conversation, compared against a remembered id rather than a
    "has run" flag for the StrictMode reason `WorkspacePageHost` gives. Only a *defined* id closes:
    leaving a conversation is not arriving at one.
  */
  const lastSession = useRef(activeSessionId);
  useEffect(() => {
    const previous = lastSession.current;
    lastSession.current = activeSessionId;
    if (activeSessionId === undefined || activeSessionId === previous) return;
    closeWorkspaceDialog();
  }, [activeSessionId]);

  const open = dialog !== undefined && !setupActive;
  const title = dialog === undefined || dialog.page === "project" ? "" : t(TITLES[dialog.page]);
  /*
    The conversation in front of the reader when the dialog opened. Closing hands focus back to the
    control that opened it, unless the reader opened a conversation from inside.
  */
  const sessionAtOpen = useRef(activeSessionId);
  useEffect(() => {
    if (open) sessionAtOpen.current = lastSession.current;
  }, [open]);
  if (dialog?.page === "project") {
    return setupActive || scopeChanged ? null : <ProjectSettingsPage key={dialog.nonce} route={dialog} />;
  }
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) closeWorkspaceDialog(); }}>
      <DialogContent
        showCloseButton={false}
        className={cn("flex flex-col gap-0 overflow-hidden p-0", dialog?.page === "settings"
          ? SETTINGS_DIALOG_SIZE : "h-[680px] max-h-[85vh] w-[960px] max-w-[92vw]")}
        data-cadre-workspace-dialog={dialog?.page}
        finalFocus={() => lastSession.current === sessionAtOpen.current}
        /*
          Search puts the caret in its own box from its own effect (`SearchPanel`), which runs before
          the dialog's initial focus; letting the dialog focus its first control afterwards would take
          the caret back off the box and onto the close button.
        */
        {...(dialog?.page === "search" ? { onOpenAutoFocus: (event: { preventDefault(): void }) => event.preventDefault() } : {})}
      >
        {dialog !== undefined ? (
          <>
            {/*
              The Store draws its own page heading,
              and a visible second one would say the name twice.
            */}
            <DialogTitle className={dialog.page === "settings" ? "flex h-11 shrink-0 items-center border-b px-4 pr-12 text-sm font-semibold" : "sr-only"}>{title}</DialogTitle>
            {/* Search draws no heading of its own, and its query row runs the full width: a header
                row gives it a name to the eye and keeps the box clear of the `x`. */}
            {dialog.page === "search" ? (
              <div aria-hidden className="flex h-11 shrink-0 items-center pl-4 pr-12 text-sm font-semibold">{title}</div>
            ) : null}
            <div className="min-h-0 flex-1 overflow-hidden">
              {dialog.page === "search" ? <SearchPage /> : null}
              {dialog.page === "settings" ? <WorkspaceSettingsPage section={dialog.section} nonce={dialog.nonce} /> : null}
              {dialog.page === "plugins" ? <PluginStorePage preferredMachineId={dialog.machineId} /> : null}
            </div>
            {/* Last, so it paints over the body's top-right corner; no tooltip, like every close
                button (owner, 2026-10-28). */}
            <Button
              variant="ghost"
              size="icon"
              aria-label={t("misc.dialog.close")}
              data-testid="workspace-dialog-close"
              className="absolute right-2 top-2 z-10 h-7 w-7 text-muted-foreground hover:text-foreground"
              onClick={closeWorkspaceDialog}
            >
              <X aria-hidden />
            </Button>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

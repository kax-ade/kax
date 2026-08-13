import { useSessionState } from "../react/context.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog.js";

/**
 * The dirty gate of a project switch (spec §6.1), rendered.
 *
 * The switcher asked the store (`requestDirtyConfirm`) and is now suspended on the answer; this
 * dialog is that question on screen. Two buttons and no third option on purpose: "Save all" saves
 * and lets the switch proceed, "Cancel" stands the switch down as a true no-op - nothing has been
 * captured, closed or restored yet. Closing the dialog any other way (Escape, the overlay) is a
 * cancel, because an unanswered switch would hang its queue forever.
 */
export function DirtySwitchDialog() {
  const pending = useSessionState((s) => s.dirtyConfirm);
  const answer = useSessionState((s) => s.answerDirtyConfirm);
  if (!pending) return null;

  return (
    <Dialog open onOpenChange={(next) => { if (!next) answer("cancel"); }}>
      <DialogContent showCloseButton={false} className="max-w-sm" aria-label="unsaved changes">
        <DialogHeader>
          <DialogTitle className="text-sm">Unsaved changes</DialogTitle>
          <DialogDescription>
            Some editors have unsaved changes. Save them before switching projects, or cancel to
            stay where you are.
          </DialogDescription>
        </DialogHeader>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => answer("cancel")}>Cancel</Button>
          <Button onClick={() => answer("save")}>Save all</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

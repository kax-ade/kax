import type { ReactNode } from "react";
import { useT } from "../i18n/index.js";
import { Button } from "./ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.js";

/**
 * The question asked before `session.takeover` is sent for an occupied conversation.
 *
 * Presentation only: the caller decides what the process is and what the confirm promises, because
 * the two differ by whether the daemon could name the process (see `occupancy` in `SessionPanel`) -
 * a pid it can ask to stop, or a writer lock it can only report. The dialog carries the caveat that
 * used to sit permanently under the take-over button, which is why it is a dialog: the caveat is
 * worth a sentence at the moment of deciding and was noise on every render before that.
 *
 * Cancel comes first in the DOM so Radix's open-focus lands on the answer that ends nothing - the
 * rule `TakeKeyboardConfirm` follows for the other take-over, and `PermissionPrompt` before it.
 *
 * **The double-send guard lives here, not on the region that opens this**, for the reason that
 * component gives: the dialog restores focus to its opener on close, and a `disabled` control cannot
 * take focus - so disabling the region would swap a double send for focus dumped on `<body>`.
 * Re-opening to read the sentence again therefore stays possible; sending it twice does not.
 */
export function TakeoverDialog({
  open,
  title,
  destructive = false,
  process,
  caveat,
  confirmLabel,
  pendingLabel,
  sent,
  onConfirm,
  onClose,
}: {
  open: boolean;
  /** Overrides the take-over title - the force-stop question asks something else. */
  title?: string;
  /** The confirm ends a process without letting it finish: styled as the destructive action. */
  destructive?: boolean;
  /** Which process holds the conversation, as a sentence; may emphasise the process within it. */
  process: ReactNode;
  /** What confirming will and will not do. */
  caveat: string;
  confirmLabel: string;
  /** What the dead confirm says while the daemon is at work. */
  pendingLabel: string;
  /** A take-over has been sent and not yet answered. */
  sent: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-md">
        <DialogHeader className="text-left">
          <DialogTitle>{title ?? t("session.sessionPanel.takeOverDialogTitle")}</DialogTitle>
          {/* `asChild`: two sentences in two paragraphs, where Radix's default is a single `<p>`. */}
          <DialogDescription asChild>
            <div className="space-y-2 text-sm text-muted-foreground">
              <p>{process}</p>
              <p>{caveat}</p>
            </div>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("session.sessionPanel.takeOverCancel")}</Button>
          <Button variant={destructive ? "destructive" : "default"} disabled={sent} onClick={onConfirm}>
            {sent ? pendingLabel : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

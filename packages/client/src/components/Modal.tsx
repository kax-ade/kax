import { type ReactNode } from "react";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog.js";

export function Modal({
  open,
  title,
  onClose,
  children,
  finalFocus,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  finalFocus?: () => HTMLElement | boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="w-auto max-w-[90vw] max-h-[80vh] overflow-hidden p-0"
        {...(finalFocus === undefined ? {} : { finalFocus })}>
        {/* The hosted content provides its own visible header; expose an accessible
            name for the dialog without rendering a duplicate heading. */}
        <DialogTitle className="sr-only">{title}</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  );
}

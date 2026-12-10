import { useState } from "react";
import { Play } from "lucide-react";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog.js";

export function SuspensionNotice({ sessionId, disabled }: { sessionId: string; disabled: boolean }) {
  const t = useT();
  const controller = useController();
  const rewound = useSessionState((state) => state.sessions.get(sessionId)?.suspension?.reason === "rewound");
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" data-testid="suspended-composer" disabled={disabled}
      className="relative z-20 col-start-1 row-start-1 flex min-h-16 items-center justify-center gap-2 rounded-t-xl bg-card px-4 py-3 text-center text-xs text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:bg-row-hover focus-visible:text-foreground active:bg-row-selected"
      onClick={() => setOpen(true)}>
      <Play className="size-4 shrink-0" aria-hidden />{t(rewound ? "session.rewind.suspended" : "session.providerFork.suspended")}
    </button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader><DialogTitle>{t("session.providerFork.resume")}</DialogTitle>
          <DialogDescription>{t(rewound ? "session.rewind.resumeNote" : "session.providerFork.resumeNote")}</DialogDescription></DialogHeader>
        <DialogFooter><Button variant="outline" onClick={() => setOpen(false)}>{t("session.providerFork.cancel")}</Button>
          <Button onClick={() => { controller.resumeSession(sessionId); setOpen(false); }}>{t("session.providerFork.resume")}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}

import { useState } from "react";
import { useController } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Label } from "./ui/label.js";
import { FOCUS_RING } from "./ui/focus.js";

/**
 * The org-tree creation dialog, lifted out of the retired Projects pane.
 *
 * There were two. `AddCheckoutDialog` is gone: it asked for a machine and a path
 * and then made the same two writes the spawn dialog now makes - a daemon project
 * and a checkout record - which made it a second, weaker route to them. Weaker
 * because a checkout without a session is a path nobody asked for, and because it
 * never asked whose machine it was registering a directory on. Choosing the path
 * per session is what replaced it -- on the composer card now (`components/draft/DraftControls.tsx`),
 * which is where the old spawn dialog's path control went.
 */

/** A relay workspace: a name, and the projects follow. */
export function NewWorkspaceDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const controller = useController();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function submit() {
    if (!name.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      await controller.createWorkspace(name.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-sm">
        <DialogHeader><DialogTitle className="text-sm">{t("project.orgDialogs.newWorkspaceTitle")}</DialogTitle></DialogHeader>
        <div className="flex flex-col gap-2">
          <Label className="text-xs">{t("project.orgDialogs.nameLabel")}</Label>
          <input
            aria-label={t("project.orgDialogs.nameAria")}
            spellCheck={false}
            className={`rounded bg-accent px-2 py-1 text-sm ${FOCUS_RING}`}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          {error ? <p aria-label={t("project.orgDialogs.errorAria")} className="text-[10px] text-destructive">{error}</p> : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>{t("project.orgDialogs.cancel")}</Button>
            <Button disabled={busy || !name.trim()} onClick={() => void submit()}>{t("project.orgDialogs.createCta")}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

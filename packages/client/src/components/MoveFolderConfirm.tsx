import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { useT } from "../i18n/index.js";

/**
 * "Another project already holds this folder -- move it?"
 *
 * Shaped after `ReconnectForPrivacyDialog`: a lead sentence, what will happen, then Cancel and the
 * affirmative. There is no reusable confirm primitive in this codebase and the two that exist are not
 * even the same shape, so this follows the Dialog-based one rather than inventing a third.
 *
 * It says what *survives* as well as what changes. The destructive-sounding half ("removes it from
 * X") is only half the truth -- the daemon project, its vcs detection and its worktrees are kept and
 * re-pointed -- and a confirm that states only the scary half gets declined for the wrong reason.
 */
export function MoveFolderConfirm({
  path,
  holder,
  onCancel,
  onConfirm,
}: {
  path: string;
  /** The project that currently holds the folder, by name. */
  holder: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogContent showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle className="text-sm">{t("project.moveFolder.title")}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-2 text-sm text-muted-foreground">
          <p className="break-all text-foreground">{t("project.moveFolder.lead", { path, project: holder })}</p>
          <p>{t("project.moveFolder.explain", { project: holder })}</p>
          <p>{t("project.moveFolder.keeps")}</p>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            {t("project.moveFolder.cancel")}
          </Button>
          <Button onClick={onConfirm}>{t("project.moveFolder.confirm")}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

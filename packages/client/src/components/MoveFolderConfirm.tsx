import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "./ui/dialog.js";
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
  /**
   * The project that currently holds the folder, by name -- **or empty, which is a real case.**
   *
   * A claim read from the store always has a name on it. A claim read from the relay's `409` does
   * not: `POST /checkouts` fills `projectName` only when it may name the holder, and the absence is
   * a disclosure decision rather than a malformed answer (#383). Empty is therefore substituted, not
   * rejected -- the decision needs the holder to *exist*, not to be named, and a sentence that
   * trails off into "is already part of ." reads as a bug in the app instead of a fact about the
   * relay.
   */
  holder: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  const project = holder.trim() === "" ? t("project.moveFolder.unnamedHolder") : holder;
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogContent showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("project.moveFolder.title")}</DialogTitle>
        </DialogHeader>
        {/* The dialog's description, so the consequence is read with its title. */}
        <DialogDescription asChild>
          <div className="flex flex-col gap-2 text-sm text-muted-foreground">
            <p className="break-all text-foreground">{t("project.moveFolder.lead", { path, project })}</p>
            <p>{t("project.moveFolder.explain", { project })}</p>
            <p>{t("project.moveFolder.keeps")}</p>
          </div>
        </DialogDescription>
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

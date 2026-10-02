import { useState } from "react";
import type { WorktreeInfo } from "@cadre/protocol";
import { AlertTriangle, Trash2 } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog.js";

/**
 * "Remove this worktree?" — and the one thing a confirmation must never do is describe only the
 * harmless half (#1138).
 *
 * # What it states, and why each sentence is unconditional
 *
 * - **The folder goes.** Always true, and the first thing said.
 * - **Uncommitted work goes, and there is no undo.** Also always true — `git worktree remove` deletes
 *   the directory. The count is added when the daemon's status says there is one, but the sentence
 *   is not withheld when the status says clean: `worktree.status` comes from a watcher that debounces,
 *   so "clean" is a reading up to a few hundred milliseconds old, and a confirmation that promised
 *   "nothing will be lost" on that basis would be lying in exactly the case it matters.
 * - **A deleted branch is gone unless merged or pushed.** Said on the checkbox, because that is the
 *   control that decides it, and stated as the *consequence* rather than as "also delete the branch":
 *   the branch is the only part of this that survives in a colleague's clone, and the reader is the
 *   only one who knows whether theirs has been pushed.
 *
 * # Force is a second decision, not a checkbox on the first
 *
 * `force` only exists when the checkout is dirty, and it is offered as the *continuation* of the
 * refusal rather than as an option up front: a reader whose worktree is clean never sees it, and one
 * whose is not is asked a second, narrower question ("delete the files too?"). That is why this is
 * two states rather than one form — agreeing to delete a folder is not the same consent as agreeing
 * to delete the files inside it.
 *
 * # A running chat is refused by the daemon, and the reader learns it here
 *
 * The remove button is not disabled for a worktree a chat is running in. A disabled control whose
 * reason is another part of the screen is the worse answer: the reason is "something else is using
 * this", the daemon says it in as many words, and this dialog is where the reader is already looking.
 * So the refusal arrives here and is shown verbatim.
 */
export function WorktreeRemoveDialog({
  worktree,
  status,
  busy,
  onSubmit,
  onClose,
}: {
  worktree: WorktreeInfo;
  status: WorktreeInfo["status"];
  busy: boolean;
  onSubmit: (deleteRef: boolean, force: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  const [deleteRef, setDeleteRef] = useState(false);
  // The dirty checkout's second question. `undefined` is "not asked yet"; `true` is "the reader
  // agreed to lose the files", which is what turns the submit into a forced one.
  const [force, setForce] = useState<boolean | undefined>(undefined);
  const [failure, setFailure] = useState<string>();
  const dirty = status.state !== "clean";
  const missing = worktree.missing === true;
  // A missing checkout has no files to lose, so the dirty question does not apply to it whatever the
  // status said — the daemon reports it clean for exactly that reason.
  const needsForce = dirty && !missing;

  async function submit(forced: boolean): Promise<void> {
    setFailure(undefined);
    try {
      await onSubmit(deleteRef, forced);
    } catch (err) {
      // A refusal the daemon gave (a live session in it, a lock held by git) is shown as it arrived:
      // it is a whole sentence about a condition this dialog cannot see.
      setFailure(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-md" data-worktree-remove-dialog="">
        <DialogHeader>
          <DialogTitle>{t("project.worktrees.removeTitle", { ref: worktree.ref })}</DialogTitle>
          <DialogDescription>{t("project.worktrees.removeLead", { path: worktree.path })}</DialogDescription>
        </DialogHeader>

        <div className="grid gap-2 text-xs">
          {/* The loss, said once and plainly. `role="note"` is not a thing; this is prose, and the
              destructive ink is what carries the weight for a reader who is scanning. */}
          <p className="text-destructive">{t("project.worktrees.removeLoses")}</p>
          {needsForce ? (
            <p className="flex items-start gap-1 text-destructive" data-worktree-dirty-warning="">
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
              <span>
                {status.changedFiles === 1
                  ? t("project.worktrees.removeDirty_one", { count: 1 })
                  : t("project.worktrees.removeDirty_other", { count: status.changedFiles })}
              </span>
            </p>
          ) : null}

          {/* A checkbox rather than a switch: this is a field of a form the reader is about to submit,
              not a setting that applies on its own. Radix's `Switch` is used elsewhere in this app for
              the second kind (see `RelayOnlySwitch`), and borrowing it here would say "this took
              effect" about something that does not take effect until the button below is pressed. */}
          <label className="flex items-start gap-2 pt-1" htmlFor="worktree-delete-ref">
            <input
              id="worktree-delete-ref"
              type="checkbox"
              className="mt-0.5 h-3.5 w-3.5"
              checked={deleteRef}
              disabled={busy}
              onChange={(event) => setDeleteRef(event.target.checked)}
            />
            <span className="min-w-0">
              <span className="block">{t("project.worktrees.removeDeleteRef", { ref: worktree.ref })}</span>
              <span className="block text-muted-foreground">{t("project.worktrees.removeDeleteRefHint", { ref: worktree.ref })}</span>
            </span>
          </label>

          {failure !== undefined ? (
            <p role="alert" className="text-destructive">
              {failure}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            {t("project.worktrees.cancel")}
          </Button>
          {/*
            The second question, and only when the first one ran into the dirty checkout. Two buttons
            rather than a checkbox: a checkbox plus a submit is three states for two intents, and the
            question being asked ("delete the files as well?") is a *different* question from the one
            the dialog opened with.
          */}
          {needsForce && force !== true ? (
            <Button type="button" variant="destructive" disabled={busy} data-worktree-force="" onClick={() => { setForce(true); void submit(true); }}>
              <Trash2 aria-hidden />
              {t("project.worktrees.removeDirtyCta")}
            </Button>
          ) : (
            <Button type="button" variant="destructive" disabled={busy} data-worktree-remove-submit="" onClick={() => void submit(force === true)}>
              <Trash2 aria-hidden />
              {t("project.worktrees.removeCta")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

import { useState } from "react";
import { GitBranch } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog.js";
import { Input } from "../ui/input.js";
import { refNameProblem } from "./refName.js";
import { classifyWorktreeFailure } from "./worktreeErrors.js";

/**
 * "New worktree…" — the branch, an optional base, and what git said when it refused (#1138).
 *
 * # The default base is stated, and it is the same one the draft control uses
 *
 * An empty base means the project's reported default branch (`project.defaultRef`), and **HEAD of this
 * checkout** when the daemon has not reported one — which is exactly what the composer's fourth
 * control sends (`draftSpawn.draftTarget` passes `base: project.defaultRef`), so the two doors that
 * cut a worktree agree rather than each having its own idea. The hint names which of the two applies,
 * because the difference decides where the new branch starts: a reader who expected `origin/main` and
 * silently got a colleague's local HEAD would be starting work from the wrong commit with nothing on
 * screen having said so.
 *
 * # Validation is split deliberately, and the split is the design
 *
 * - **The name** is checked in the browser ({@link refNameProblem}), because every rule is decidable
 *   from the characters alone and a typo should be answered under the field being typed in rather
 *   than after a round trip. The daemon re-checks it and is the authority; this is an honest UI, not
 *   the enforcement.
 * - **Whether the name is free** is not decidable in the browser at all — it depends on the
 *   repository — so it is the daemon's answer, and {@link classifyWorktreeFailure} routes it back to
 *   this same field rather than to a notice elsewhere on the page. That round trip is why `Create`
 *   stays enabled for a name that merely *looks* usable.
 *
 * The dialog owns its own submit state so a refusal does not unmount it: closing and reopening would
 * lose the typed name, which is the one thing the reader would have to retype.
 */
export function WorktreeCreateDialog({
  project,
  defaultBase,
  refKind,
  busy,
  onSubmit,
  onClose,
}: {
  /** The project's name, for the lead sentence. */
  project: string;
  /**
   * The repository's reported default branch, when the daemon has one — the base an empty field means,
   * and the same value the composer's worktree control sends. `undefined` is a daemon that reported
   * none, where git starts the new branch at HEAD.
   */
  defaultBase: string | undefined;
  /** `vcs.refKind` — "branch" for git, which is what every string here is about. */
  refKind: string;
  busy: boolean;
  onSubmit: (ref: string, base: string | undefined) => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  const [ref, setRef] = useState("");
  // `""` is "the default", and the default is resolved at submit rather than at mount: a listing that
  // lands with the project's reported branch a moment after this dialog opens must not be missed.
  const [base, setBase] = useState("");
  const [failure, setFailure] = useState<string>();

  const trimmed = ref.trim();
  // `undefined` means usable. The empty case is a *disabled button*, not an error: nothing has been
  // mistyped yet, and `D7`'s rule is that an untouched form is not an error state.
  const problem = trimmed === "" ? undefined : refNameProblem(trimmed);
  const canSubmit = trimmed !== "" && problem === undefined && !busy;

  async function submit(): Promise<void> {
    if (!canSubmit) return;
    setFailure(undefined);
    try {
      // An empty field means the default, and the default is `defaultBase` when the daemon reported
      // one — see the file header. `undefined` is only for a repository that reported none, where
      // `git worktree add -b` starts at HEAD.
      const chosen = base.trim() === "" ? defaultBase : base.trim();
      await onSubmit(trimmed, chosen);
    } catch (err) {
      const classified = classifyWorktreeFailure(err, trimmed);
      // A refused *name* is said here, under the field. Anything else has been reported by the
      // section above the list, where a failure about the repository belongs.
      if (classified.kind !== "other") setFailure(t(classified.key));
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-w-md" data-worktree-create-dialog="">
        <DialogHeader>
          <DialogTitle>{t("project.worktrees.createTitle")}</DialogTitle>
          <DialogDescription>{t("project.worktrees.createLead", { project })}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="grid gap-1">
            <label className="text-xs font-medium" htmlFor="worktree-ref">
              {t("project.worktrees.createRefLabel")}
            </label>
            <Input
              id="worktree-ref"
              aria-label={t("project.worktrees.createRefAria")}
              // Autofocus: the name is the one thing this dialog is for, and a second click to reach
              // the only field is a click that has no other candidate.
              autoFocus
              className="font-mono"
              placeholder={t("project.worktrees.createRefPlaceholder")}
              value={ref}
              disabled={busy}
              onChange={(event) => {
                setRef(event.target.value);
                setFailure(undefined);
              }}
            />
            {/* A refusal from the daemon replaces the hint, rather than stacking beside it: two
                sentences under one field is one too many when the second contradicts the first. */}
            {failure !== undefined ? (
              <p role="alert" className="text-xs text-destructive">
                {failure}
              </p>
            ) : problem !== undefined ? (
              <p role="alert" className="text-xs text-destructive">
                {t(problem)}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">{t("project.worktrees.createRefHint")}</p>
            )}
          </div>
          <div className="grid gap-1">
            <label className="text-xs font-medium" htmlFor="worktree-base">
              {t("project.worktrees.createBaseLabel")}
            </label>
            <Input
              id="worktree-base"
              aria-label={t("project.worktrees.createBaseAria")}
              className="font-mono"
              placeholder={defaultBase ?? "HEAD"}
              value={base}
              disabled={busy}
              onChange={(event) => setBase(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {t("project.worktrees.createBaseHint", {
                base: defaultBase ?? t("project.worktrees.createBaseUnset"),
                refKind: refKind.toLowerCase(),
              })}
            </p>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
              {t("project.worktrees.cancel")}
            </Button>
            <Button type="submit" disabled={!canSubmit} data-worktree-create-submit="">
              <GitBranch aria-hidden />
              {t("project.worktrees.createCta")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

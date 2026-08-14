import { useSyncExternalStore } from "react";
import { Modal } from "../components/Modal.js";
import { pendingWorktreeDiscard, subscribeToWorktreeDiscard } from "./explorerActions.js";

/**
 * The one dialog in front of "Discard worktree".
 *
 * The command is on an Explorer context menu and used to dispatch `worktree.remove` on the click -
 * no prompt, no undo, and (before the same change) no report if the command was dropped or the daemon
 * refused it. A right-click that lands one row off the intended one is all it takes.
 *
 * ## What the copy says, and why
 *
 * It names the **ref and the checkout directory**. The ref is how the tree labels the root
 * (`project (ref)`) so it is what the reader just right-clicked; the path is what makes that
 * unambiguous, because `main` and `develop` occur in every project and the mistake being guarded
 * against is landing one row off. The path is also literally what a discard deletes.
 *
 * It states the mitigation rather than leaving the reader to fear the worst: plain `git worktree
 * remove` refuses a tree with uncommitted or untracked files, so work that has not been committed is
 * not what is at risk here. That refusal now arrives as a visible failure too (`controller.ts` reports
 * the daemon's `"vcs"` errors), so the honest summary is "this removes the checkout; it will not throw
 * away uncommitted work".
 *
 * ## Why it renders from module state
 *
 * `explorerActions.ts` is registered into VS Code's `CommandsRegistry` at boot and holds no React. It
 * publishes the request; this subscribes. Same shape, and the same reason, as `WorkbenchProblems`.
 *
 * Mounted by `main.tsx` beside `App`, and by the workbench scenario - the two places that install the
 * action host, because a prompt that only the app has would make the scenario page dispatch a discard
 * the app would have asked about.
 */
export function WorktreeDiscardConfirm() {
  const pending = useSyncExternalStore(subscribeToWorktreeDiscard, pendingWorktreeDiscard, pendingWorktreeDiscard);
  if (!pending) return null;

  return (
    <Modal open title="Discard worktree" onClose={pending.cancel}>
      <div data-worktree-discard-confirm className="flex w-[28rem] max-w-full flex-col gap-3 p-4">
        <p className="text-sm font-medium text-foreground">Discard the worktree for {pending.ref}?</p>
        <p className="truncate rounded bg-muted px-2 py-1 font-mono text-xs text-foreground" title={pending.path}>
          {pending.path}
        </p>
        <p className="text-sm text-muted-foreground">
          This removes the checkout directory from disk. Git refuses to remove a worktree with
          uncommitted or untracked files, so work you have not committed is not thrown away - but the
          checkout itself does not come back.
        </p>
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            className="h-control rounded-md bg-accent px-3 text-sm hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)]"
            onClick={pending.cancel}
          >
            Cancel
          </button>
          {/*
            Not the default focus and not the primary colour: the safe answer to a destructive
            question should be the one a stray Enter gives.
          */}
          <button
            type="button"
            className="h-control rounded-md bg-destructive px-3 text-sm font-medium text-destructive-foreground hover:opacity-90"
            onClick={pending.confirm}
          >
            Discard worktree
          </button>
        </div>
      </div>
    </Modal>
  );
}

import { useSyncExternalStore } from "react";
import {
  clearWorkbenchProblem,
  subscribeToWorkbenchProblems,
  workbenchProblems,
  type WorkbenchProblem,
} from "./problems.js";

/**
 * The one place a workbench failure is on screen.
 *
 * Rendered from `AppShell`, so it is inside the providers and inside the root `ErrorBoundary` - but
 * it renders from module state rather than from the store, because the failure it exists for
 * happens *before* anything is connected and sometimes before the workbench exists at all.
 *
 * Positioned over the parts rather than inside them, and that is the point: the failure this was
 * built for leaves the sidebar and editor as two empty rectangles, so a message rendered *into*
 * either of them would be a message inside the thing that did not start.
 */
export function WorkbenchProblems() {
  const problems = useSyncExternalStore(subscribeToWorkbenchProblems, workbenchProblems, workbenchProblems);
  if (problems.length === 0) return null;
  return (
    <div
      // `aria-live` on the container as well as `role="alert"` per card: the container is what
      // exists before the first problem does, and a live region has to be in the DOM to announce.
      aria-live="assertive"
      className="pointer-events-none fixed inset-x-0 bottom-0 z-50 flex flex-col items-center gap-2 p-4"
      data-workbench-problems
    >
      {problems.map((problem) => (
        <ProblemCard key={problem.id} problem={problem} />
      ))}
    </div>
  );
}

function ProblemCard({ problem }: { problem: WorkbenchProblem }) {
  return (
    <div
      role="alert"
      data-workbench-problem={problem.what}
      // The destructive edge becomes a destructive tint *in* the card fill rather than a
      // `bg-destructive/10` layer: this card floats over the editor, so a translucent fill would
      // let code show through an alert. Mixing into `--card` keeps it opaque and still reads red.
      className="pointer-events-auto flex w-full max-w-xl flex-col gap-2 rounded-md bg-[color-mix(in_srgb,var(--destructive)_10%,var(--card))] p-3 shadow-lg"
    >
      <p className="text-sm font-medium text-foreground">{problem.what}</p>
      {/* The reason, verbatim - the same rule the root ErrorBoundary follows. */}
      <p className="max-h-24 overflow-y-auto break-words font-mono text-xs text-destructive">{problem.detail}</p>
      <div className="flex items-center justify-end gap-2">
        {/*
          Dismiss is offered for a sticky problem too. Nothing here is load-bearing enough to trap a
          user behind it, and a message that cannot be closed is one they will work around by
          reloading - which is the more destructive of the two answers.
        */}
        <button
          type="button"
          className="h-control rounded-md bg-accent px-3 text-sm hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)]"
          onClick={() => clearWorkbenchProblem(problem.id)}
        >
          Dismiss
        </button>
        {problem.offerReload ? (
          <button
            type="button"
            data-workbench-problem-reload
            className="h-control rounded-md bg-accent px-3 text-sm hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)]"
            onClick={() => window.location.reload()}
          >
            Reload
          </button>
        ) : null}
        {problem.retry ? (
          <button
            type="button"
            data-workbench-problem-retry
            className="h-control rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
            onClick={() => {
              // Cleared first, so a retry that fails the same way re-reports rather than looking
              // like nothing happened - `reportWorkbenchProblem` keys on `what`, so the card comes
              // back in place with the new reason.
              clearWorkbenchProblem(problem.id);
              problem.retry?.();
            }}
          >
            Retry
          </button>
        ) : null}
      </div>
    </div>
  );
}

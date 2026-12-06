/**
 * Where a workbench failure is *said out loud*.
 *
 * ## Why this exists
 *
 * Everything the workbench does is asynchronous and almost everything that calls it fires and
 * forgets: opening a session tab, opening a diff, toggling a markdown preview, and above all
 * starting the service graph itself. Every one of those had the same failure mode - a rejected
 * promise, at best a console line nobody has open (in a packaged Tauri build there is no console at
 * all), and on screen a button that did nothing or a pane that stayed empty. `installGlobalErrorReporting`
 * makes such a rejection *greppable*; it deliberately renders nothing, and states so. This is the
 * other half: the small number of failures a user has to be told about, with the retry where one
 * exists.
 *
 * ## Why not `INotificationService`
 *
 * The obvious answer is VS Code's own notification toasts, and it does not work here: in this
 * build `INotificationService` resolves to `StandaloneNotificationService`
 * (`vs/editor/standalone/browser/standaloneServices.js`), whose `error()` is `console.error` and
 * whose `notify()` returns a `NO_OP` handle. The notifications *part* is not mounted in views mode,
 * so a toast routed through it is exactly as invisible as the rejection it replaced - and worse,
 * looks like it worked. Measured before writing this, not assumed.
 *
 * ## Deliberately free of any VS Code import
 *
 * Reachable from jsdom unit tests, and from the boot path *before* the workbench exists - which is
 * the case that matters most, because "the workbench never started" is the failure with no other
 * surface at all.
 */

import { describeError } from "../components/ErrorBoundary.js";

/** One thing that failed, in the terms a user can act on. */
export interface WorkbenchProblem {
  /** Stable across a re-report of the same failure, so the surface does not stack duplicates. */
  readonly id: string;
  /** What did not happen: "The editor could not start", "Could not open the diff". */
  readonly what: string;
  /** The reason, verbatim. A message without it costs a bug report its one piece of evidence. */
  readonly detail: string;
  /** Present when there is something to press. Absent for a failure nothing can retry. */
  readonly retry?: () => void;
  /** Optional labelled action button (e.g. "Sign in again" on a revoked-device notice, #203 §F). */
  readonly action?: { readonly label: string; readonly onAction: () => void };
  /**
   * Offer a full reload beside the retry.
   *
   * For the one failure a retry provably cannot fix: a dynamic import that failed is remembered by
   * the module map, so re-running the same `import()` returns the same rejection and the retry is
   * honest but useless. Same judgement as `ErrorBoundary`'s `offerReload` - right at the root,
   * wrong for one pane among many.
   */
  readonly offerReload: boolean;
  /** Held until dismissed. A fatal start failure is not a toast you can wait out. */
  readonly sticky: boolean;
}

let problems: readonly WorkbenchProblem[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

export function workbenchProblems(): readonly WorkbenchProblem[] {
  return problems;
}

export function subscribeToWorkbenchProblems(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Report a failure, and hand back its id.
 *
 * **Keyed by `what`**, so a failure that repeats replaces its own entry rather than stacking: the
 * markdown toggle and the diff button are things a user presses again, and three copies of one
 * message is a worse surface than one. The newest reason and the newest retry win, because they
 * belong to the attempt the user just made.
 *
 * Always logged as well as shown. The console line is what a user can be asked to copy, and it
 * carries the error object - with its stack - which the rendered text cannot.
 */
export function reportWorkbenchProblem(
  what: string,
  error: unknown,
  options: {
    retry?: () => void;
    action?: { readonly label: string; readonly onAction: () => void };
    sticky?: boolean;
    offerReload?: boolean;
  } = {},
): string {
  console.error(`[cadre] ${what}`, error);
  const problem: WorkbenchProblem = {
    id: what,
    what,
    detail: describeError(error),
    retry: options.retry,
    action: options.action,
    offerReload: options.offerReload ?? false,
    sticky: options.sticky ?? false,
  };
  problems = [...problems.filter((held) => held.id !== problem.id), problem];
  notify();
  return problem.id;
}

/** Drop one problem - the Dismiss button, and what a successful retry does. */
export function clearWorkbenchProblem(id: string): void {
  const next = problems.filter((problem) => problem.id !== id);
  if (next.length === problems.length) return;
  problems = next;
  notify();
}

/** Test seam: forget everything, as a fresh page would. */
export function resetWorkbenchProblems(): void {
  problems = [];
  notify();
}

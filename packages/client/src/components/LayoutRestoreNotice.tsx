import { useSessionState } from "../react/context.js";

/**
 * "The layout came back, but not all of it."
 *
 * A restore that could not reopen every tab (a session gone from the roster, a machine offline)
 * or had to fall back flat says so here, once - the tabs themselves went **latent**, not lost
 * (spec §7), so the message is a report rather than an alarm. Same shape and placement as
 * `SpawnFailureNotice`, and for the same reason it does not clear itself: a message that vanishes
 * on its own is one a user who looked away never sees. The next restore's report replaces it.
 */
export function LayoutRestoreNotice() {
  const notice = useSessionState((s) => s.layoutNotice);
  const setLayoutNotice = useSessionState((s) => s.setLayoutNotice);
  if (notice === undefined) return null;

  return (
    <div
      role="status"
      aria-label="layout restore report"
      className="m-2 rounded-md border border-border px-3 py-2 text-xs"
    >
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 text-muted-foreground">{notice}</p>
        <button
          type="button"
          className="shrink-0 rounded border border-border px-2 py-0.5 text-[10px] hover:bg-accent"
          onClick={() => setLayoutNotice(undefined)}
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}

import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";

/**
 * "You pressed Spawn and no session appeared."
 *
 * The only failure in the app that had **no surface at all**. Every other refusal reaches something:
 * a rejected send has `SendFailureNotice`, a refused rebind reaches the transcript, a dead connection
 * has `DaemonUnavailable`. A refused *spawn* reaches none of them, because `cadred` answers it with
 * `emitError(this.newId(), …)` - an error stamped with a session id it invents and never registers -
 * so there is no roster row, no panel and no transcript anybody is reading. The dialog closed and
 * nothing happened.
 *
 * Rendered in the sidebar column, directly under `ProjectSwitcher`: that is where the Spawn button
 * lives, so the answer appears where the question was asked rather than in a corner of the editor.
 *
 * Dismissible, and it does not clear itself on a timer. A message that vanishes on its own is one a
 * user who looked away never sees, and this one carries the daemon's own explanation - the only text
 * that says *which* refusal it was. Starting another spawn clears it (`controller.ts`), because then
 * it is a stale answer to a superseded question.
 */
export function SpawnFailureNotice() {
  const t = useT();
  const failure = useSessionState((s) => s.spawnFailure);
  const setSpawnFailure = useSessionState((s) => s.setSpawnFailure);
  if (!failure) return null;

  return (
    <div
      role="alert"
      aria-label={t("spawn.spawnFailureNotice.ariaLabel")}
      className="m-2 rounded-md bg-destructive/10 px-3 py-2 text-xs"
    >
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 text-destructive">
          {t("spawn.spawnFailureNotice.noSession", { reason: failure.reason })}
        </p>
        <button
          type="button"
          className="shrink-0 rounded px-2 py-0.5 text-[10px] hover:bg-accent"
          onClick={() => setSpawnFailure(undefined)}
        >
          {t("spawn.spawnFailureNotice.dismiss")}
        </button>
      </div>
    </div>
  );
}

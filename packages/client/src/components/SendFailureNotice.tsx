import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { Button } from "./ui/button.js";

/**
 * "You did that and nothing happened", for one session.
 *
 * One component because there is one mechanism (`store.sendFailures`) and two causes, and the reader
 * needs to be told which: a command that **never left** can be retried once the connection is back,
 * while one the daemon **refused** will be refused again until something changes - somebody releases
 * the turn, an owner changes your role. Wording that covered both would tell them to reconnect for a
 * problem that has nothing to do with the connection.
 *
 * Rendered by the transcript (where the `draft` matters - assistant-ui has already cleared the
 * composer, so this is the only surviving copy of what was typed) and by the terminal (where there
 * is no transcript to carry an error line, so a refused keystroke would otherwise be silent).
 */
export function SendFailureNotice({ sessionId, className }: { sessionId: string; className?: string }) {
  const t = useT();
  const failure = useSessionState((s) => s.sendFailures.get(sessionId));
  const setSendFailure = useSessionState((s) => s.setSendFailure);
  if (!failure) return null;

  return (
    <div
      role="alert"
      aria-label={t("spawn.sendFailureNotice.ariaLabel")}
      className={className ?? "my-2 rounded-md bg-destructive/10 px-3 py-2 text-sm"}
    >
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 break-words text-destructive">
          {failure.reason
            ? t("spawn.sendFailureNotice.withReason", { what: failure.what, reason: failure.reason })
            : t("spawn.sendFailureNotice.noConnection", { what: failure.what })}
        </p>
        <Button
          type="button"
          size="xs" variant="ghost" className="shrink-0"
          onClick={() => setSendFailure(sessionId)}
        >
          {t("spawn.sendFailureNotice.dismiss")}
        </Button>
      </div>
      {failure.draft ? (
        <p className="mt-1 whitespace-pre-wrap break-words rounded bg-muted px-2 py-1 text-xs text-foreground">
          {failure.draft}
        </p>
      ) : null}
    </div>
  );
}

import type { MentionRef } from "@cadre/protocol";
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
export function SendFailureNotice({ sessionId, className, onResend }: {
  sessionId: string;
  className?: string;
  /**
   * Send the reader's text again, by hand. Passed only by a surface whose sends are chat messages -
   * the transcript - because the same notice reports a refused keystroke in the terminal, where
   * "again" would mean something else entirely. Never automatic: a message that did arrive and only
   * lost its answer would run the agent twice.
   */
  onResend?: (draft: string, mentions: readonly MentionRef[]) => void;
}) {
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
        {onResend && failure.draft ? (
          <Button
            type="button"
            size="xs" variant="outline" className="shrink-0"
            onClick={() => {
              const draft = failure.draft as string;
              const mentions = failure.draftMentions ?? [];
              // Cleared first: a resend that fails again raises a fresh notice of its own.
              setSendFailure(sessionId);
              onResend(draft, mentions);
            }}
          >
            {t("spawn.sendFailureNotice.resend")}
          </Button>
        ) : null}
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
      {/*
        **A failed plugin turn is named rather than offered back as text.**

        The two halves are rendered independently and are **not** exclusive, which an earlier version
        of this comment claimed: a disconnect can strand a person's message and a plugin's at once,
        and that notice carries both — the reader's words to resend, and the plugin's name beside
        them. What matters for each is only what it is: the draft is the reader's own text and the
        only surviving copy of it, while a plugin's message is not theirs to resend — resending it
        through this composer would record a *human* turn, which is the misattribution the
        attribution field exists to prevent, from the other end. A notice whose only subject is a
        plugin's turn therefore carries no draft at all. See `store/controller.ts` (#1110).
      */}
      {failure.plugin ? (
        <p className="mt-1 break-words text-xs text-muted-foreground">{failure.plugin}</p>
      ) : null}
    </div>
  );
}

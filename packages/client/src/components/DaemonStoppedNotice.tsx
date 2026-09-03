import { useEffect, useState, type ReactElement } from "react";
import { useLocalDaemonControls } from "../daemon/context.js";
import { useT } from "../i18n/index.js";

/**
 * "The engine on this machine isn't running" — in the sidebar's notice stack, beside the two
 * update notices, with a Start button.
 *
 * # Why a third notice, when `DaemonUnavailable` already exists
 *
 * `DaemonUnavailable` is the full-bleed overlay over the editor, and it is gated on the **local**
 * context being active with its connection in error. In a relay workspace a dead local daemon
 * produced nothing at all: every machine row still drew, the app looked healthy, and the first sign
 * was a spawn that never started. The notice stack is the one surface that is visible in every
 * context and already means "the engine on this machine needs something from you" — so a stopped
 * engine belongs there, said in the same voice as an outdated one.
 *
 * `hidden` is how `AppShell` keeps the two from saying the same thing at once: when the overlay is
 * up, this yields to it.
 *
 * # Why it is dismissable, and how the dismissal ends
 *
 * A contributor who runs the engine from a terminal, or who has deliberately stopped it, does not
 * want a permanent banner. Dismissal is per *episode*: it lasts until the engine is next seen
 * running, so a stop that happens again later brings the notice back, which is honest — the problem
 * came back too. There is no boot nonce to key on, because there is no boot.
 *
 * # What it does not do
 *
 * Diagnose. A `failed` start has a kind, a hint and a log tail, and `DaemonControls` in Settings
 * renders all of it; this shows the one-sentence message and points there. A banner that tried to
 * be the settings page would be the settings page, badly.
 */
export function DaemonStoppedNotice({
  hidden = false,
  onOpenSettings,
}: {
  /** True while `DaemonUnavailable` is on screen, which already says this and offers the same start. */
  hidden?: boolean;
  onOpenSettings: () => void;
}): ReactElement | null {
  const t = useT();
  const daemon = useLocalDaemonControls();
  const [dismissed, setDismissed] = useState(false);

  const state = daemon.status?.state;
  const down = state === "stopped" || state === "failed" || state === "starting";
  // The dismissal ends the moment the engine is seen running again: the next stop is a new episode.
  useEffect(() => {
    if (state === "running") setDismissed(false);
  }, [state]);
  if (!daemon.available || hidden || !down || dismissed) return null;

  const starting = daemon.busy === "start" || daemon.busy === "restart" || state === "starting";
  const canStart = daemon.status?.canStart !== false;
  const failure = state === "failed" ? daemon.status?.error?.message : undefined;

  return (
    // `role="alert"`, as its two siblings in this stack have, so the three read as one surface and
    // the specs find them the same way. An independent review pointed out that `alert` is assertive
    // and this banner persists; that is true of all three, and changing one would make the stack
    // inconsistent — a `status` role is the right change, made once for the whole stack.
    <div
      role="alert"
      aria-label={t("connection.daemonStopped.ariaLabel")}
      data-testid="daemon-stopped-notice"
      data-state={state}
      className="m-2 rounded-md bg-warn/10 px-3 py-2 text-xs"
    >
      <p className="font-medium text-foreground">
        {state === "failed" ? t("connection.daemonStopped.titleFailed") : t("connection.daemonStopped.title")}
      </p>
      <p className="mt-1 text-muted-foreground">{t("connection.daemonStopped.body")}</p>
      {failure ? (
        // The CLI's own sentence, as text. The kind, the hint and the log are in Settings.
        <p className="mt-1 break-words font-mono text-[11px] text-muted-foreground">{failure}</p>
      ) : null}
      <div className="mt-2 flex gap-2">
        {canStart ? (
          <button
            type="button"
            className="rounded bg-accent px-2 py-0.5 text-[11px] hover:bg-accent/70"
            aria-busy={starting}
            disabled={daemon.busy !== null || state === "starting"}
            onClick={() => daemon.start()}
          >
            {starting ? t("connection.daemonStopped.starting") : t("connection.daemonStopped.start")}
          </button>
        ) : null}
        <button
          type="button"
          className="rounded px-2 py-0.5 text-[11px] hover:bg-accent"
          onClick={onOpenSettings}
        >
          {t("connection.daemonStopped.openSettings")}
        </button>
        <button
          type="button"
          className="rounded px-2 py-0.5 text-[11px] hover:bg-accent"
          onClick={() => setDismissed(true)}
        >
          {t("connection.daemonStopped.dismiss")}
        </button>
      </div>
    </div>
  );
}

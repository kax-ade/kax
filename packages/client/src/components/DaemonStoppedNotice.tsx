import { useEffect, useState, type ReactElement } from "react";
import { useLocalDaemonControls } from "../daemon/context.js";
import { useT } from "../i18n/index.js";
import { Button } from "./ui/button.js";
import { isUnresponsive } from "../daemon/status.js";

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
  const [confirming, setConfirming] = useState(false);

  const state = daemon.status?.state;
  const down = state === "stopped" || state === "failed" || state === "starting";
  // The dismissal ends the moment the engine is seen running again: the next stop is a new episode.
  useEffect(() => {
    if (state === "running") setDismissed(false);
  }, [state]);
  const notice = daemon.autoRestart;
  if (!daemon.available || hidden) return null;
  // The one-time "restarted for you" line (#1368), once the engine is back: one message, not one per
  // image and per history page.
  if (!down && notice !== null) {
    return (
      <div
        role="alert"
        aria-label={t("connection.daemonStopped.autoRestartedAria")}
        data-testid="daemon-auto-restarted-notice"
        data-kind={notice.kind}
        className="m-2 rounded-md bg-warn/10 px-3 py-2 text-xs"
      >
        <p className="text-foreground">
          {notice.kind === "restarted" ? t("connection.daemonStopped.autoRestarted") : t("connection.daemonStopped.autoRestartGaveUp")}
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button type="button" size="xs" variant="ghost" onClick={daemon.dismissAutoRestart}>
            {t("connection.daemonStopped.dismiss")}
          </Button>
        </div>
      </div>
    );
  }
  if (!down || dismissed) return null;
  const unresponsive = isUnresponsive(daemon.status);

  const starting = daemon.busy === "start" || daemon.busy === "restart" || state === "starting";
  const canStart = !unresponsive && daemon.status?.canStart !== false;
  const restarting = daemon.busy === "restart";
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
      data-state={unresponsive ? "unresponsive" : state}
      className="m-2 rounded-md bg-warn/10 px-3 py-2 text-xs"
    >
      <p className="font-medium text-foreground">
        {unresponsive
          ? t("connection.daemonStopped.titleUnresponsive")
          : state === "failed"
            ? t("connection.daemonStopped.titleFailed")
            : t("connection.daemonStopped.title")}
      </p>
      <p className="mt-1 text-muted-foreground">
        {unresponsive ? t("connection.daemonStopped.bodyUnresponsive") : t("connection.daemonStopped.body")}
      </p>
      {notice?.kind === "gave-up" ? (
        <p className="mt-1 text-muted-foreground">{t("connection.daemonStopped.autoRestartGaveUp")}</p>
      ) : null}
      {confirming ? (
        <p className="mt-1 text-foreground" data-testid="daemon-restart-confirm">{t("connection.daemonStopped.confirmRestart")}</p>
      ) : null}
      {failure && !unresponsive ? (
        // The CLI's own sentence, as text. The kind, the hint and the log are in Settings.
        <p className="mt-1 break-words font-mono text-xs text-muted-foreground">{failure}</p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        {canStart ? (
          <Button
            type="button"
            size="xs" variant="outline"
            aria-busy={starting}
            disabled={daemon.busy !== null || state === "starting"}
            onClick={() => daemon.start()}
          >
            {starting ? t("connection.daemonStopped.starting") : t("connection.daemonStopped.start")}
          </Button>
        ) : null}
        {unresponsive && !confirming ? (
          <Button
            type="button"
            size="xs" variant="outline"
            aria-busy={restarting}
            disabled={daemon.busy !== null}
            onClick={() => setConfirming(true)}
          >
            {restarting ? t("connection.daemonStopped.restarting") : t("connection.daemonStopped.restart")}
          </Button>
        ) : null}
        {unresponsive && confirming ? (
          <>
            {/* Confirmed first: ending a wedged engine interrupts every conversation it runs. */}
            <Button
              type="button"
              size="xs" variant="outline"
              onClick={() => { setConfirming(false); daemon.restart(); }}
            >
              {t("connection.daemonStopped.confirm")}
            </Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setConfirming(false)}>
              {t("connection.daemonStopped.cancel")}
            </Button>
          </>
        ) : null}
        <Button
          type="button"
          size="xs" variant="ghost"
          onClick={onOpenSettings}
        >
          {t("connection.daemonStopped.openSettings")}
        </Button>
        <Button
          type="button"
          size="xs" variant="ghost"
          onClick={() => setDismissed(true)}
        >
          {t("connection.daemonStopped.dismiss")}
        </Button>
      </div>
    </div>
  );
}

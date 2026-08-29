import { useState, type ReactElement } from "react";
import { useLocalDaemonControls } from "../daemon/context.js";
import { daemonVersionSkew, restartCost } from "../daemon/status.js";
import { useT } from "../i18n/index.js";
import { BUILD_VERSION } from "../platform/buildVersion.js";

/**
 * "This app has installed a newer `cadre`; the daemon is still running the old one."
 *
 * # Why this state exists on purpose
 *
 * An app update replaces `cadre.exe` on disk and deliberately does **not** restart the daemon.
 * Restarting it kills every running agent session and nothing adopts them back
 * (`crates/cadre-daemon/src/durability.rs`), so the cheap half of an update is applied silently and
 * the expensive half is left here, for a moment the user picks. See
 * `docs/superpowers/specs/2026-08-29-client-auto-update-design.md` §4.
 *
 * # Why the confirmation is two-step and not a modal
 *
 * The action destroys work, so it needs a deliberate second act — but a modal would be a heavier
 * interruption than the situation deserves, and this banner is not urgent: a skewed daemon still
 * runs everything. The second click reveals the count and the real button, which puts the number in
 * front of the user at the moment they are deciding rather than in prose they have already skipped.
 *
 * **The confirmation is also required when the count is unknown**, which is the common case rather
 * than an edge: a daemon old enough to need this update is very likely older than the
 * `activeSessions` field itself. `restartNeedsConfirmation` encodes that; treating an absent count
 * as zero would make the first update the one that silently kills live work.
 *
 * # Why it cannot fire for a remote machine
 *
 * `useLocalDaemonControls` is `cadre daemon status --json`, a loopback probe. A daemon reached over
 * the relay is never described by it, and a colleague's machine on a different release is normal.
 */
export function DaemonUpdateNotice({
  /** Injectable so a test does not depend on the version the harness happens to be built with. */
  appVersion = BUILD_VERSION,
}: { appVersion?: string } = {}): ReactElement | null {
  const t = useT();
  const daemon = useLocalDaemonControls();
  const [dismissedBoot, setDismissedBoot] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const skew = daemon.available ? daemonVersionSkew(daemon.status, appVersion) : undefined;
  // Keyed on the daemon's boot nonce, like `StaleEngineNotice`: dismissal covers *this* daemon, and
  // a restart that does not resolve the skew mints a new nonce and brings the notice back — which is
  // honest, because the problem did not go away either.
  const boot = daemon.status?.info?.nonce ?? "";
  if (skew === undefined || dismissedBoot === boot) return null;

  const cost = restartCost(skew);
  const restart = (): void => {
    setConfirming(false);
    daemon.restart();
  };

  return (
    <div
      role="alert"
      aria-label={t("connection.daemonUpdate.ariaLabel")}
      className="m-2 rounded-md bg-warn/10 px-3 py-2 text-xs"
    >
      <p className="font-medium text-foreground">{t("connection.daemonUpdate.title")}</p>
      <p className="mt-1 text-muted-foreground">
        {t("connection.daemonUpdate.body", { actual: skew.actual, expected: skew.expected })}
      </p>

      {confirming ? (
        <>
          <p className="mt-2 text-foreground">
            {/*
              Three distinct sentences rather than one with a plural rule, because "we do not know"
              and "none" are different claims and neither may be rendered as the other. `count`
              drives i18next's own plural selection for the known case.
            */}
            {cost.kind === "unknown"
              ? t("connection.daemonUpdate.confirmUnknown")
              : cost.kind === "none"
                ? t("connection.daemonUpdate.confirmNone")
                : t("connection.daemonUpdate.confirmSessions", { count: cost.count })}
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              className="rounded bg-warn px-2 py-0.5 text-[11px] text-background hover:bg-warn/80"
              aria-busy={daemon.busy === "restart"}
              disabled={daemon.busy !== null}
              onClick={restart}
            >
              {daemon.busy === "restart"
                ? t("connection.daemonUpdate.restarting")
                : t("connection.daemonUpdate.confirmRestart")}
            </button>
            <button
              type="button"
              className="rounded px-2 py-0.5 text-[11px] hover:bg-accent"
              onClick={() => setConfirming(false)}
            >
              {t("connection.daemonUpdate.cancel")}
            </button>
          </div>
        </>
      ) : (
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            className="rounded bg-accent px-2 py-0.5 text-[11px] hover:bg-accent/70"
            aria-busy={daemon.busy === "restart"}
            disabled={daemon.busy !== null}
            // Unconditional. A reported zero is up to one poll interval old, so it is not evidence
            // that nothing is running *now* — see `restartCost`.
            onClick={() => setConfirming(true)}
          >
            {daemon.busy === "restart"
              ? t("connection.daemonUpdate.restarting")
              : t("connection.daemonUpdate.restart")}
          </button>
          <button
            type="button"
            className="rounded px-2 py-0.5 text-[11px] hover:bg-accent"
            onClick={() => setDismissedBoot(boot)}
          >
            {t("connection.daemonUpdate.dismiss")}
          </button>
        </div>
      )}
    </div>
  );
}

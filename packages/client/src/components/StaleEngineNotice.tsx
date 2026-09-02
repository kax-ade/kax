import { useState, type ReactElement } from "react";
import { useLocalDaemonControls } from "../daemon/context.js";
import { daemonVersionSkew, engineBuildSkew } from "../daemon/status.js";
import { useT } from "../i18n/index.js";
import { APP_BUILD, BUILD_VERSION, type BuildStamp } from "../platform/buildVersion.js";

/**
 * "The engine on this machine is older than the app" (#451).
 *
 * # The failure this replaces
 *
 * A feature was reported missing five times in one session while the code was present and correct
 * each time; a `cadred` built before it merged was serving the app. Nothing on the wire said so —
 * `cadreVersion` and `protocolVersion` are both a static `0.1.0` that has never been bumped — so
 * the only diagnosis available was comparing file mtimes against PR merge times by hand. The user
 * saw a missing feature and concluded the feature did not exist.
 *
 * # Why here and not in Settings
 *
 * `LocalDaemonSettings` carries the same fact, and should: it is where a person goes to *act* on
 * the engine. But the reader this exists for is not in Settings — they are looking at the app
 * wondering where a feature went, and a note behind two clicks is one they will never open. So this
 * sits in the sidebar column directly under `ProjectSwitcher`, beside `SpawnFailureNotice`, which
 * is there for the same reason: the only failure with no surface at all is the one nobody finds.
 *
 * # Dismissal, and when it comes back
 *
 * Dismissed per **engine boot**, keyed on the daemon's own boot nonce. Never forever: it would then
 * be hidden the next time it mattered. Never un-dismissible: a developer who knows exactly why
 * their engine is behind should be able to make it go away for the process they have judged. A
 * restart that does not fix it produces a new boot, and the notice returns — which is the honest
 * answer, because the problem did not go away either.
 *
 * # What it does not do
 *
 * Nothing is gated on this and nothing is refused. A stale engine still runs sessions, and a hard
 * refusal would be a far worse failure than the one being fixed. The protocol already degrades
 * unknown fields on purpose; this is a diagnostic, not enforcement.
 *
 * # Why it cannot fire for a remote machine
 *
 * It reads `useLocalDaemonControls`, whose status is `cadre daemon status --json` — a loopback
 * probe of a process on this machine. A daemon over the relay is never described by it, and never
 * carries a build stamp at all (see the protocol field's own note). A colleague's machine on a
 * different build is normal, and this must stay silent about it.
 *
 * # Why it yields to `DaemonUpdateNotice`
 *
 * A released update moves the commit *and* the version, so after every update both skews are true
 * of the same engine and the same remedy clears both. Two banners for one fact is the lesser
 * problem. The greater one is that this notice's Restart is a single click — right for the
 * checkout case it was written for, where nothing is at stake but a missing feature — while the
 * version notice puts the running-session count in front of the reader before it restarts. Shown
 * side by side, this one is a way around that step. So when `daemonVersionSkew` speaks, this does
 * not; it remains the signal for the case only it can see, a commit that moved under a version
 * that did not.
 *
 * It yields on the *skew*, not on whether the other notice is currently visible — deliberately.
 * "Not now" on the version notice is a decision about this engine for this boot, and the same
 * remedy resurfacing under a different title would be the same nag, now with the unconfirmed
 * button. Settings still carries the build-skew note undismissed (`DaemonControls`), so the fact
 * is not lost, only the second banner.
 */
export function StaleEngineNotice({
  /** Injectable so the test does not depend on the checkout it happens to be run from. */
  appBuild = APP_BUILD,
  /** Likewise, for the version the harness happens to be built with. */
  appVersion = BUILD_VERSION,
}: { appBuild?: BuildStamp | null; appVersion?: string } = {}): ReactElement | null {
  const t = useT();
  const daemon = useLocalDaemonControls();
  const [dismissedBoot, setDismissedBoot] = useState<string | null>(null);

  const skew = daemon.available ? engineBuildSkew(daemon.status, appBuild) : undefined;
  const superseded = daemon.available && daemonVersionSkew(daemon.status, appVersion) !== undefined;
  // The engine's own boot nonce (§7.6), which is what makes "this one" a thing that can be
  // acknowledged: it is minted per boot and survives a restart on the same pid and port.
  const boot = daemon.status?.info?.nonce ?? "";
  if (skew === undefined || superseded || dismissedBoot === boot) return null;

  return (
    <div
      role="alert"
      aria-label={t("connection.staleEngine.ariaLabel")}
      className="m-2 rounded-md bg-warn/10 px-3 py-2 text-xs"
    >
      <p className="font-medium text-foreground">{t("connection.staleEngine.title")}</p>
      <p className="mt-1 text-muted-foreground">
        {t("connection.staleEngine.body", {
          engineCommit: skew.engineCommit,
          // The date alone, sliced rather than formatted: it is an RFC 3339 string whose first ten
          // characters are the calendar date, and a locale-formatted date here would buy nothing a
          // reader comparing two builds needs.
          engineDate: skew.engineCommittedAt.slice(0, 10),
          appCommit: skew.appCommit,
        })}
      </p>
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          className="rounded bg-accent px-2 py-0.5 text-[11px] hover:bg-accent/70"
          aria-busy={daemon.busy === "restart"}
          disabled={daemon.busy !== null}
          onClick={daemon.restart}
        >
          {daemon.busy === "restart"
            ? t("connection.staleEngine.restarting")
            : t("connection.staleEngine.restart")}
        </button>
        <button
          type="button"
          className="rounded px-2 py-0.5 text-[11px] hover:bg-accent"
          onClick={() => setDismissedBoot(boot)}
        >
          {t("connection.staleEngine.dismiss")}
        </button>
      </div>
    </div>
  );
}

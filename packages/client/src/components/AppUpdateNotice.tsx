import { useEffect, useState, type ReactElement } from "react";
import { useT } from "../i18n/index.js";
import {
  APP_UPDATE_CHECK_INTERVAL_MS,
  checkForAppUpdate,
  installAppUpdate,
  type AppUpdateStatus,
} from "../platform/appUpdate.js";

/**
 * "A new version is ready — restart to get it."
 *
 * # Why this half needs no confirmation
 *
 * Installing an app update costs the user nothing. `cadred` is spawned detached, so it is not this
 * process's child and survives the app being replaced — every running agent session is still there
 * afterwards. That is the entire reason the update is split in two: this half is free and can be
 * offered freely, while the half that would kill sessions lives in `DaemonUpdateNotice` behind a
 * confirmation. See `docs/superpowers/specs/2026-08-29-client-auto-update-design.md` §2.
 *
 * # Why it is a banner and not an auto-restart
 *
 * Nothing here restarts the app on its own. The window may be in front of someone mid-sentence, and
 * an editor that vanished to install itself would be a worse citizen than one that waits. The design
 * calls for applying the update on quit as well, which belongs on the app's exit path rather than in
 * a React component; this is the affordance for the user who would rather have it now.
 *
 * # Silence
 *
 * A build with no feed compiled in — every `pnpm dev`, the web target, the scenario harness, and any
 * fork's installer — reports `disabled` and renders nothing at all. That is not "up to date": it is
 * a build in no position to make the claim, and `checkForAppUpdate` keeps the two distinct.
 */
export function AppUpdateNotice({
  /** Injectable so tests drive the states directly instead of standing up a fake host bridge. */
  check = checkForAppUpdate,
  install = installAppUpdate,
}: {
  check?: () => Promise<AppUpdateStatus>;
  install?: () => Promise<void>;
} = {}): ReactElement | null {
  const t = useT();
  const [status, setStatus] = useState<AppUpdateStatus>({ state: "disabled" });
  const [installing, setInstalling] = useState(false);
  const [failed, setFailed] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const run = (): void => {
      void check().then((next) => {
        if (!cancelled) setStatus(next);
      });
    };
    run();
    const timer = setInterval(run, APP_UPDATE_CHECK_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [check]);

  if (status.state !== "available" || dismissed === status.version) return null;

  const onInstall = (): void => {
    setInstalling(true);
    setFailed(false);
    // No `.then`: on Windows Tauri terminates this process during the install, so the success path
    // is unobservable by construction. Only the rejection is worth wiring up — an install that
    // failed leaves the app running, and a button stuck on "Installing..." forever would be the
    // only sign of it.
    void install().catch(() => {
      setInstalling(false);
      setFailed(true);
    });
  };

  return (
    <div
      role="status"
      aria-label={t("connection.appUpdate.ariaLabel")}
      className="m-2 rounded-md bg-accent/20 px-3 py-2 text-xs"
    >
      <p className="font-medium text-foreground">
        {t("connection.appUpdate.title", { version: status.version })}
      </p>
      <p className="mt-1 text-muted-foreground">{t("connection.appUpdate.body")}</p>
      {failed ? (
        <p className="mt-1 text-warn">{t("connection.appUpdate.failed")}</p>
      ) : null}
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          className="rounded bg-accent px-2 py-0.5 text-[11px] hover:bg-accent/70"
          aria-busy={installing}
          disabled={installing}
          onClick={onInstall}
        >
          {installing ? t("connection.appUpdate.installing") : t("connection.appUpdate.install")}
        </button>
        <button
          type="button"
          className="rounded px-2 py-0.5 text-[11px] hover:bg-accent"
          onClick={() => setDismissed(status.version)}
        >
          {t("connection.appUpdate.dismiss")}
        </button>
      </div>
    </div>
  );
}

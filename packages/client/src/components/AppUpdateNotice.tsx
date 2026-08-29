import { useEffect, useRef, useState, type ReactElement } from "react";
import { useSessionState } from "../react/context.js";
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
 * # Why a launch-time install rather than the on-quit one the design first asked for
 *
 * A *silent* on-quit install is not available, which took reading the bundled NSIS template to
 * establish. `WindowsUpdateInstallMode::nsis_args` passes `/R` in both silent modes — `passive` and
 * `quiet` — and the template's `.onInstSuccess` answers that flag with
 * `nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe"`, relaunching the app. Installing as
 * the app closed would therefore reopen the window the user had just shut.
 *
 * `/R` cannot be dropped: it comes from `install_mode.nsis_args()`, a separate link in the argument
 * chain from the user's `installerArgs`, so `clear_installer_args()` does not reach it. The one mode
 * that omits it is `basicUi`, which emits no mode flags at all — but it is interactive by design
 * (the user clicks through a wizard) and `install_mode` is read from global config with no per-call
 * override, so adopting it to buy an on-quit path would also make the ordinary button interactive
 * and non-restarting. That is a trade, not an impossibility, and it is a bad one.
 *
 * At launch the very same relaunch is correct: it leaves them running the new version, which is the
 * point. So the constraint picks the design rather than fighting it.
 *
 * Opt-in, once. The first update offers "Always install at launch" beside "Install and restart";
 * until someone takes it, nothing installs unprompted. `autoInstallUpdates` records the answer in
 * `~/.cadre/gui` through the settings document, not in `localStorage`.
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
  const auto = useSessionState((s) => s.autoInstallUpdates);
  const setAuto = useSessionState((s) => s.setAutoInstallUpdates);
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

  /*
    The opted-in path: install as soon as a check finds something, which on the first check of a
    session is launch time.

    `firstStatus` rather than `status`, so this fires once per app run and not again six hours later
    while the user is mid-sentence — the whole argument for launch-time is that it is the moment an
    interruption costs nothing, and a timer tick is not that moment. A later check still surfaces the
    banner, and the install then happens at the next launch.
  */
  const armed = auto && status.state === "available" && !installing && !failed;
  const firstStatus = useRef(true);
  useEffect(() => {
    if (status.state !== "available") return;
    if (!firstStatus.current) return;
    firstStatus.current = false;
    if (!armed) return;
    setInstalling(true);
    void install().catch(() => {
      setInstalling(false);
      setFailed(true);
    });
  }, [status, armed, install]);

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
        {/* Offered only while the answer is still "ask". Once someone has opted in this branch is
            unreachable anyway, because the effect above installs before the banner renders. */}
        {auto ? null : (
          <button
            type="button"
            className="rounded px-2 py-0.5 text-[11px] hover:bg-accent"
            disabled={installing}
            onClick={() => {
              setAuto(true);
              onInstall();
            }}
          >
            {t("connection.appUpdate.always")}
          </button>
        )}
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

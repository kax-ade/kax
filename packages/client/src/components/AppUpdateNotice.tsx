import { useEffect, useRef, useState, type ReactElement } from "react";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import {
  APP_UPDATE_CHECK_INTERVAL_MS,
  checkForAppUpdate,
  installAppUpdate,
  type AppUpdateStatus,
} from "../platform/appUpdate.js";

/** The dismissal a failed check records: not a version, so it cannot hide an update banner. */
const FAILED_DISMISSED = "\u0000failed";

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

  /*
    Whether the status on screen arrived at launch. The install effect below may act on that status
    alone, so the origin has to travel with the result: a ref written just before `setStatus` is read
    by the effect that status change triggers, and there is no render in between.

    "Launch" is a *window*, not a counter, and it closes at the first timer tick. That is the
    definition the rule actually rests on — launch time is the moment an interruption costs nothing,
    and an hour in is not that moment whichever check the result came from — and it is also what makes
    this survive `React.StrictMode` (`main.tsx`), which sets the effect up, tears it down and sets it
    up again while refs live on: the rehearsal's check is cancelled and never applied, and the real
    one still lands inside the window. A counter of calls would have labelled it a tick.

    The same reasoning covers the other two ways a second check can start before the first tick — a
    new `check` identity re-running this effect, and a launch check still in flight when the tick
    fires. The former stays launch; the latter's late result does not, because the window has closed
    by the time it lands.
  */
  useEffect(() => {
    if (status.state !== "failed") setDismissed((held) => (held === FAILED_DISMISSED ? null : held));
  }, [status]);
  const launchWindow = useRef(true);
  const fromLaunch = useRef(false);
  useEffect(() => {
    let cancelled = false;
    const run = (): void => {
      void check().then((next) => {
        if (cancelled) return;
        fromLaunch.current = launchWindow.current;
        // A failed re-check does not take down an update already known to exist: a moment offline
        // an hour in says nothing about whether that release is still there (#750).
        setStatus((previous) => (next.state === "failed" && previous.state === "available" ? previous : next));
      });
    };
    run();
    const timer = setInterval(() => {
      launchWindow.current = false;
      run();
    }, APP_UPDATE_CHECK_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [check]);

  /*
    The opted-in path: install when the *launch* check finds something, and at no other time.

    Two guards, for two different reasons. `fromLaunch` is the rule itself: a timer tick that finds
    an update an hour into someone's session surfaces the banner and nothing more, because the whole
    argument for launch-time is that it is the moment an interruption costs nothing, and a tick is
    not that moment — the install then happens at the next launch. `decided` makes the launch
    decision final: without it, flipping the preference off and on in settings would re-arm this
    effect while the launch status is still on screen and restart the app from a settings toggle.

    The first version of this guard cleared a flag on the first *available* status rather than the
    launch one, which let a `current` launch result leave it armed for the tick that later found the
    release. The "does not install on a timer tick" case is what caught that.
  */
  const armed = auto && status.state === "available" && !installing && !failed;
  const decided = useRef(false);
  useEffect(() => {
    if (status.state !== "available" || !fromLaunch.current || decided.current) return;
    decided.current = true;
    if (!armed) return;
    setInstalling(true);
    void install().catch(() => {
      setInstalling(false);
      setFailed(true);
    });
  }, [status, armed, install]);

  if (status.state === "failed") {
    // Dismissed until a check next succeeds, whatever the wording of the next failure: an offline
    // laptop's errors vary (DNS, timeout, refused) and each would otherwise bring the line back.
    if (dismissed === FAILED_DISMISSED) return null;
    return (
      <div
        role="status"
        aria-label={t("connection.appUpdate.checkFailedAria")}
        className="m-2 flex items-start gap-2 rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
      >
        <p className="flex-1">{t("connection.appUpdate.checkFailed", { reason: status.reason })}</p>
        <button
          type="button"
          className="rounded px-2 py-0.5 text-[11px] hover:bg-accent"
          onClick={() => setDismissed(FAILED_DISMISSED)}
        >
          {t("connection.appUpdate.checkFailedDismiss")}
        </button>
      </div>
    );
  }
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

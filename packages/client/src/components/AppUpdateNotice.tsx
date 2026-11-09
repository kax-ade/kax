import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import {
  APP_UPDATE_CHECK_INTERVAL_MS,
  cancelAppUpdate,
  checkForAppUpdate,
  installAppUpdate,
  type AppUpdateStatus,
  type InstallOutcome,
  type UpdateProgress,
} from "../platform/appUpdate.js";
import { usePlatform } from "../platform/context.js";
import {
  STALL_TICK_MS,
  advanceEstimate,
  describeEstimate,
  etaMessage,
  startEstimate,
  type RateState,
} from "../platform/updateProgress.js";
import { formatBytes } from "./project/idleWorktrees.js";
import { Button } from "./ui/button.js";

/**
 * Where the install is (#1477). It used to be two booleans, `installing` and `failed`, which was
 * enough when the only thing on screen was "Installing..." for the whole of a download that can take
 * fifteen minutes. Now the download has a bar, can be cancelled, and a failure carries its reason.
 */
type InstallState =
  | { phase: "idle" }
  | { phase: "downloading"; estimate: RateState; cancelling: boolean }
  | { phase: "installing" }
  | { phase: "cancelled" }
  | { phase: "failed"; reason: string };

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
  cancel = cancelAppUpdate,
  now = () => performance.now(),
}: {
  check?: () => Promise<AppUpdateStatus>;
  /** Resolves only on a cancel: a successful install ends this process. See `installAppUpdate`. */
  install?: (onProgress: (progress: UpdateProgress) => void) => Promise<InstallOutcome>;
  cancel?: () => Promise<boolean>;
  /** The clock speed and time left are measured on, in milliseconds. Injectable for tests. */
  now?: () => number;
} = {}): ReactElement | null {
  const t = useT();
  const platform = usePlatform();
  const auto = useSessionState((s) => s.autoInstallUpdates);
  const setAuto = useSessionState((s) => s.setAutoInstallUpdates);
  const [status, setStatus] = useState<AppUpdateStatus>({ state: "disabled" });
  const [installState, setInstallState] = useState<InstallState>({ phase: "idle" });
  const [manualFailed, setManualFailed] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const busy = installState.phase === "downloading" || installState.phase === "installing";
  const failed = installState.phase === "failed";
  const nowRef = useRef(now);
  nowRef.current = now;

  /*
    One entry point for both the button and the launch-time auto-install, so both show the same
    progress and both can be cancelled. No success branch: a successful install ends this process
    (Windows exits inside the installer, macOS restarts after it), so the only answers that arrive
    are a cancel and a failure.
  */
  const startInstall = useCallback((): void => {
    setManualFailed(false);
    setInstallState({ phase: "downloading", estimate: startEstimate(nowRef.current()), cancelling: false });
    const onProgress = (progress: UpdateProgress): void => {
      if (progress.phase === "installing") {
        setInstallState({ phase: "installing" });
        return;
      }
      const at = nowRef.current();
      setInstallState((previous) =>
        previous.phase === "downloading"
          ? { ...previous, estimate: advanceEstimate(previous.estimate, progress.downloaded, progress.total, at) }
          : previous,
      );
    };
    void install(onProgress).then(
      (outcome) => {
        if (outcome.state === "cancelled") setInstallState({ phase: "cancelled" });
      },
      (error: unknown) => setInstallState({ phase: "failed", reason: reasonOf(error) }),
    );
  }, [install]);

  /*
    A stalled download sends nothing, and without this its last speed would stay on screen as if
    bytes were still arriving. Each tick re-reads the same byte count, so the smoothed speed decays
    towards zero and the time left turns to "unknown" (`updateProgress.ts`).
  */
  const downloading = installState.phase === "downloading";
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(() => {
      const at = nowRef.current();
      setInstallState((previous) =>
        previous.phase === "downloading" && at - previous.estimate.windowStart >= STALL_TICK_MS
          ? {
              ...previous,
              estimate: advanceEstimate(previous.estimate, previous.estimate.downloaded, previous.estimate.total, at),
            }
          : previous,
      );
    }, STALL_TICK_MS);
    return () => clearInterval(timer);
  }, [downloading]);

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
  const armed = auto && status.state === "available" && !busy && !failed;
  const decided = useRef(false);
  useEffect(() => {
    if (status.state !== "available" || !fromLaunch.current || decided.current) return;
    decided.current = true;
    if (!armed) return;
    startInstall();
  }, [status, armed, startInstall]);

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
        <p className="min-w-0 flex-1 break-words">{t("connection.appUpdate.checkFailed", { reason: status.reason })}</p>
        <Button
          type="button"
          size="xs" variant="ghost" className="shrink-0"
          onClick={() => setDismissed(FAILED_DISMISSED)}
        >
          {t("connection.appUpdate.checkFailedDismiss")}
        </Button>
      </div>
    );
  }
  if (status.state !== "available" || dismissed === status.version) return null;

  const onCancel = (): void => {
    setInstallState((previous) => (previous.phase === "downloading" ? { ...previous, cancelling: true } : previous));
    // `false` means it was too late — the installer already has the bytes — and the `installing`
    // report is on its way; either way the pending install settles the state, not this.
    void cancel().then(
      (stopped) => {
        if (!stopped) setInstallState((previous) => (previous.phase === "downloading" ? { ...previous, cancelling: false } : previous));
      },
      () => setInstallState((previous) => (previous.phase === "downloading" ? { ...previous, cancelling: false } : previous)),
    );
  };

  const releasePage = status.releasePage;
  const onManual = (): void => {
    if (releasePage === undefined) return;
    setManualFailed(false);
    void Promise.resolve(platform.openExternal(releasePage)).catch(() => setManualFailed(true));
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
      {installState.phase === "downloading" || installState.phase === "installing" ? (
        <DownloadProgress state={installState} />
      ) : null}
      {installState.phase === "cancelled" ? (
        <p className="mt-1 text-muted-foreground">{t("connection.appUpdate.cancelled")}</p>
      ) : null}
      {installState.phase === "failed" ? (
        <p className="mt-1 break-words text-destructive">
          {t("connection.appUpdate.failed", { reason: installState.reason })}
        </p>
      ) : null}
      {manualFailed && releasePage !== undefined ? (
        <p className="mt-1 break-all text-destructive">{t("connection.appUpdate.manualFailed", { url: releasePage })}</p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {installState.phase === "downloading" ? (
          <Button
            type="button"
            size="xs" variant="outline"
            disabled={installState.cancelling}
            onClick={onCancel}
          >
            {t("connection.appUpdate.cancel")}
          </Button>
        ) : (
          <Button
            type="button"
            size="xs" variant="outline"
            aria-busy={busy}
            disabled={busy}
            onClick={startInstall}
          >
            {installState.phase === "installing"
              ? t("connection.appUpdate.installing")
              : failed
                ? t("connection.appUpdate.retry")
                : t("connection.appUpdate.install")}
          </Button>
        )}
        {/* Offered only while the answer is still "ask". Once someone has opted in this branch is
            unreachable anyway, because the effect above installs before the banner renders. */}
        {auto || busy ? null : (
          <Button
            type="button"
            size="xs" variant="ghost"
            onClick={() => {
              setAuto(true);
              startInstall();
            }}
          >
            {t("connection.appUpdate.always")}
          </Button>
        )}
        {busy ? null : (
          <Button
            type="button"
            size="xs" variant="ghost"
            onClick={() => setDismissed(status.version)}
          >
            {t("connection.appUpdate.dismiss")}
          </Button>
        )}
        {releasePage === undefined || installState.phase === "installing" ? null : (
          <Button type="button" size="xs" variant="link" className="px-0" onClick={onManual}>
            {t("connection.appUpdate.manual")}
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * The bar and the line under it: "12 MB of 40 MB · 44 KB/s · about 11 min left". Whatever is not
 * known yet — the size, the speed, the time — says "unknown" in its place rather than showing zero,
 * and a download of unknown size gets a bar that moves without claiming a percentage.
 */
function DownloadProgress({
  state,
}: {
  state: Extract<InstallState, { phase: "downloading" } | { phase: "installing" }>;
}): ReactElement {
  const t = useT();
  if (state.phase === "installing") {
    return (
      <div className="mt-2">
        <div
          role="progressbar"
          aria-label={t("connection.appUpdate.downloadingAria")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={100}
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        >
          <div className="h-full w-full bg-primary" />
        </div>
      </div>
    );
  }
  const estimate = describeEstimate(state.estimate);
  const percent = estimate.fraction === null ? null : Math.round(estimate.fraction * 100);
  const size = estimate.total === null
    ? t("connection.appUpdate.progressOfUnknown", { downloaded: formatBytes(estimate.downloaded) })
    : t("connection.appUpdate.progressOf", {
        downloaded: formatBytes(estimate.downloaded),
        total: formatBytes(estimate.total),
      });
  const speed = estimate.bytesPerSecond === null
    ? t("connection.appUpdate.speedUnknown")
    : t("connection.appUpdate.speed", { speed: formatBytes(estimate.bytesPerSecond) });
  const eta = estimate.secondsLeft === null ? null : etaMessage(estimate.secondsLeft);
  const left = eta === null
    ? t("connection.appUpdate.etaUnknown")
    : eta.key === "etaSeconds"
      ? t("connection.appUpdate.etaSeconds", eta.params)
      : eta.key === "etaMinutes"
        ? t("connection.appUpdate.etaMinutes", eta.params)
        : t("connection.appUpdate.etaHours", eta.params);
  /*
    `aria-live="off"`: the banner is a `status` region, which announces every change, and this line
    changes four times a second. The bar carries the same text as `aria-valuetext` for a reader who
    asks for it.
  */
  return (
    <div className="mt-2" aria-live="off">
      <div
        role="progressbar"
        aria-label={t("connection.appUpdate.downloadingAria")}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent === null ? {} : { "aria-valuenow": percent })}
        aria-valuetext={`${size} · ${speed} · ${left}`}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        {percent === null ? (
          <div className="h-full w-full animate-pulse bg-primary/40" />
        ) : (
          <div className="h-full bg-primary transition-[width] duration-300" style={{ width: `${percent}%` }} />
        )}
      </div>
      <p className="mt-1 tabular-nums text-muted-foreground">
        {t("connection.appUpdate.downloading")} {size} · {speed} · {left}
      </p>
    </div>
  );
}

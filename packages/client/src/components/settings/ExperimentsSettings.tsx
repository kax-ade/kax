import { useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { Switch } from "../ui/switch.js";
import { ExperimentalBadge } from "../ExperimentalBadge.js";
import { usePlatform } from "../../platform/context.js";

/**
 * The experiments the alpha is testing, each a persisted switch that is off out of the box.
 *
 * One page rather than a row on Appearance, because what lives here is not how the app looks but
 * how a session *works*, and the page's lead says the one thing every entry shares: it is not the
 * default, and it is this device's choice alone.
 *
 * Remote workspaces leads the page: the first public release is local-only, so signing in to a relay
 * and everything that follows from it is an experiment on the desktop. The web build is a relay
 * client and nothing else, so there the row is not drawn - see `selectRemoteFeatures`.
 *
 * The turn lock (#752): shared-queue is the alpha's default, and DESIGN.md §13
 * leaves "shared-queue vs turn-lock" open until real pairs have tried both. It replaced the
 * `?features=turn-lock` query flag, which no user was ever given a way to reach.
 */
export function ExperimentsSettings() {
  const t = useT();
  const turnLock = useSessionState((s) => s.turnLockExperiment);
  const setTurnLock = useSessionState((s) => s.setTurnLockExperiment);
  const confirmationsOff = useSessionState((s) => s.pluginConfirmationsOff);
  const setConfirmationsOff = useSessionState((s) => s.setPluginConfirmationsOff);
  const { hasLocalDaemon } = usePlatform();
  const remote = useSessionState((s) => s.remoteFeaturesExperiment);
  const setRemote = useSessionState((s) => s.setRemoteFeaturesExperiment);
  return (
    <div className="flex flex-col gap-4 text-sm">
      <p className="text-xs text-muted-foreground">{t("settings.experiments.lead")}</p>
      {hasLocalDaemon ? (
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <label htmlFor="settings-experiment-remote" className="flex items-center gap-2 text-sm font-medium">
              {t("settings.experiments.remoteFeatures")}
              <ExperimentalBadge />
            </label>
            <div id="settings-experiment-remote-hint" className="mt-1 text-xs text-muted-foreground">{t("settings.experiments.remoteFeaturesHint")}</div>
          </div>
          <Switch
            id="settings-experiment-remote"
            aria-label={t("settings.experiments.remoteFeaturesAria")}
            aria-describedby="settings-experiment-remote-hint"
            checked={remote}
            onCheckedChange={setRemote}
          />
        </div>
      ) : null}
      {/*
        The plugin-confirmation bypass (D4). It lives on this page rather than beside the installed
        plugins because of what it *is*: not a fact about one plugin, but a standing decision to stop
        being asked by all of them. The label says so in its own words, and the hint spells out both
        the reach (every installed plugin) and the limit (a `node` service was never covered).
      */}
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <label htmlFor="settings-experiment-plugin-confirmations" className="flex items-center gap-2 text-sm font-medium">
            {t("settings.experiments.pluginConfirmationsOff")}
            <ExperimentalBadge />
          </label>
          <div id="settings-experiment-plugin-confirmations-hint" className="mt-1 text-xs text-muted-foreground">
            {t("settings.experiments.pluginConfirmationsOffHint")}
          </div>
        </div>
        <Switch
          id="settings-experiment-plugin-confirmations"
          aria-label={t("settings.experiments.pluginConfirmationsOffAria")}
          aria-describedby="settings-experiment-plugin-confirmations-hint"
          checked={confirmationsOff}
          onCheckedChange={setConfirmationsOff}
        />
      </div>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <label htmlFor="settings-experiment-turn-lock" className="flex items-center gap-2 text-sm font-medium">
            {t("settings.experiments.turnLock")}
            <ExperimentalBadge />
          </label>
          <div id="settings-experiment-turn-lock-hint" className="mt-1 text-xs text-muted-foreground">{t("settings.experiments.turnLockHint")}</div>
        </div>
        <Switch
          id="settings-experiment-turn-lock"
          aria-label={t("settings.experiments.turnLockAria")}
          aria-describedby="settings-experiment-turn-lock-hint"
          checked={turnLock}
          onCheckedChange={setTurnLock}
        />
      </div>
    </div>
  );
}

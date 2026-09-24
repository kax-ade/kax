import { useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { Switch } from "../ui/switch.js";
import { ExperimentalBadge } from "../ExperimentalBadge.js";

/**
 * The experiments the alpha is testing, each a persisted switch that is off out of the box.
 *
 * One page rather than a row on Appearance, because what lives here is not how the app looks but
 * how a session *works*, and the page's lead says the one thing every entry shares: it is not the
 * default, and it is this device's choice alone.
 *
 * The only entry is the turn lock (#752): shared-queue is the alpha's default, and DESIGN.md §13
 * leaves "shared-queue vs turn-lock" open until real pairs have tried both. It replaced the
 * `?features=turn-lock` query flag, which no user was ever given a way to reach.
 */
export function ExperimentsSettings() {
  const t = useT();
  const turnLock = useSessionState((s) => s.turnLockExperiment);
  const setTurnLock = useSessionState((s) => s.setTurnLockExperiment);
  return (
    <div className="flex flex-col gap-4 text-sm">
      <p className="text-xs text-muted-foreground">{t("settings.experiments.lead")}</p>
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

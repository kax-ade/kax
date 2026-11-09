import { useState } from "react";
import { useSessionState } from "../../react/context.js";
import { usePlatform } from "../../platform/context.js";
import type { Platform } from "../../platform/types.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import { NOTIFICATION_MODES, type NotificationMode } from "../../notifications/mode.js";
import { STALL_MINUTES_OPTIONS } from "../transcript/stall.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";

const MODE_KEYS = {
  off: { label: "settings.notifications.modeOff", hint: "settings.notifications.modeOffHint" },
  background: { label: "settings.notifications.modeBackground", hint: "settings.notifications.modeBackgroundHint" },
  always: { label: "settings.notifications.modeAlways", hint: "settings.notifications.modeAlwaysHint" },
} as const satisfies Record<NotificationMode, { label: MessageKey; hint: MessageKey }>;

/** What the browser says about this page's notifications, or `undefined` where that is not the question. */
function browserPermission(kind: Platform["kind"]): NotificationPermission | "unsupported" | undefined {
  if (kind !== "web") return undefined;
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return Notification.permission;
}

/**
 * When CADRE notifies the desktop (`notifications/notifier.ts`): never, only from the background, or
 * always. Radio buttons rather than a switch, because the choice that matters most — "even while I
 * am looking at it?" — is neither on nor off.
 */
export function NotificationSettings() {
  const t = useT();
  const platform = usePlatform();
  const mode = useSessionState((s) => s.notificationMode);
  const setMode = useSessionState((s) => s.setNotificationMode);
  const stallMinutes = useSessionState((s) => s.stallMinutes);
  const setStallMinutes = useSessionState((s) => s.setStallMinutes);
  const notifyBackgroundTasks = useSessionState((s) => s.notifyBackgroundTasks);
  const setNotifyBackgroundTasks = useSessionState((s) => s.setNotifyBackgroundTasks);
  // Re-read after asking, so a "blocked" the browser just decided is said at once.
  const [permission, setPermission] = useState(() => browserPermission(platform.kind));

  const choose = (next: NotificationMode) => {
    setMode(next);
    // From the click, because a browser only prompts from a user gesture.
    if (next !== "off") {
      void platform.notifications?.requestPermission?.()
        .then(() => setPermission(browserPermission(platform.kind)))
        .catch(() => {});
    }
  };

  return (
    <div className="flex flex-col gap-4 text-sm">
      <p className="text-xs text-muted-foreground">{t("settings.notifications.lead")}</p>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">{t("settings.notifications.mode")}</legend>
        {NOTIFICATION_MODES.map((option) => (
          <label key={option} className="flex cursor-pointer items-start gap-2">
            <input
              type="radio"
              name="settings-notification-mode"
              value={option}
              checked={mode === option}
              onChange={() => choose(option)}
              aria-describedby={`settings-notification-mode-${option}-hint`}
              className="mt-0.5"
            />
            <span className="min-w-0">
              <span className="block text-sm font-medium">{t(MODE_KEYS[option].label)}</span>
              <span id={`settings-notification-mode-${option}-hint`} className="block text-xs text-muted-foreground">
                {t(MODE_KEYS[option].hint)}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      {mode !== "off" && permission === "denied" ? (
        <p role="status" className="text-xs text-destructive">{t("settings.notifications.blocked")}</p>
      ) : null}
      {mode !== "off" && permission === "unsupported" ? (
        <p role="status" className="text-xs text-destructive">{t("settings.notifications.unsupported")}</p>
      ) : null}
      {/*
        The stalled-step threshold (#1396). Here rather than in a section of its own because what it
        mostly does is decide when to tell you something; the notice in the chat follows the same
        choice, so "Never" turns both off. A notification it sends still obeys the mode above.
      */}
      <div className="flex flex-col gap-1">
        <label htmlFor="settings-stall-minutes" className="text-xs font-medium text-muted-foreground">
          {t("settings.notifications.stall")}
        </label>
        <Select value={String(stallMinutes)} onValueChange={(v) => setStallMinutes(Number(v))}>
          <SelectTrigger
            id="settings-stall-minutes"
            aria-describedby="settings-stall-minutes-hint"
            className="w-48"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STALL_MINUTES_OPTIONS.map((minutes) => (
              <SelectItem key={minutes} value={String(minutes)}>
                {minutes === 0 ? t("settings.notifications.stallOff") : t("settings.notifications.stallAfter", { minutes })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span id="settings-stall-minutes-hint" className="text-xs text-muted-foreground">
          {t("settings.notifications.stallHint")}
        </span>
      </div>
      {/* Background tasks (#1387): an opt-out for their notifications alone; the mode above still rules. */}
      <label className="flex cursor-pointer items-start gap-2">
        <input
          type="checkbox"
          data-testid="settings-notify-background-tasks"
          checked={notifyBackgroundTasks}
          onChange={(event) => setNotifyBackgroundTasks(event.target.checked)}
          aria-describedby="settings-notify-background-tasks-hint"
          className="mt-0.5"
        />
        <span className="min-w-0">
          <span className="block text-sm font-medium">{t("settings.notifications.backgroundTasks")}</span>
          <span id="settings-notify-background-tasks-hint" className="block text-xs text-muted-foreground">
            {t("settings.notifications.backgroundTasksHint")}
          </span>
        </span>
      </label>
      <p className="text-xs text-muted-foreground">
        {platform.kind === "tauri" ? `${t("settings.notifications.systemHint")} ` : ""}
        {t("settings.notifications.perDevice")}
      </p>
    </div>
  );
}

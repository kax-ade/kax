/**
 * When CADRE puts a notification on the desktop.
 *
 * - `off` — never.
 * - `background` — only while CADRE is not the window in front: minimised, hidden, or behind
 *   another app. The default, because a person looking at the app already sees the event.
 * - `always` — even while CADRE is in front.
 */
export const NOTIFICATION_MODES = ["off", "background", "always"] as const;
export type NotificationMode = (typeof NOTIFICATION_MODES)[number];

export const DEFAULT_NOTIFICATION_MODE: NotificationMode = "background";

/** Validated rather than trusted: the settings document is a file a person can edit. */
export function isNotificationMode(value: unknown): value is NotificationMode {
  return typeof value === "string" && (NOTIFICATION_MODES as readonly string[]).includes(value);
}

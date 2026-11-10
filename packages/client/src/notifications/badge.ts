import type { NotificationSink } from "./notifier.js";

// App-wide, including across rail/store remounts. An old slow nonzero write must finish before a
// newer clear, even when the component that queued it has already gone away.
let pending: Promise<void> = Promise.resolve();
export function writeAppBadge(sink: NotificationSink | undefined, count: number): Promise<void> {
  pending = pending.catch(() => {}).then(async () => { await sink?.setBadgeCount?.(count); });
  return pending;
}

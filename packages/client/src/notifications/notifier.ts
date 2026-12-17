import type { SessionSummary } from "@kax/protocol";
import type { StoreApi } from "zustand";
import type { Engine } from "../engine/engine.js";
import type { SessionState } from "../store/store.js";
import { selectViewerUserId } from "../store/context.js";
import { sessionTitle } from "../components/session-list.js";
import { t } from "../i18n/index.js";
import { createNotificationFeed, type NotificationOptions } from "./notificationFeed.js";

export { FRESH_MS, SEED_WINDOW_MS, SETTLE_MS, STALL_SETTLE_MS,
  type NotificationKind, type NotificationRequest, type NotificationSink, type NotificationTarget } from "./notificationFeed.js";

export interface NotifierOptions extends NotificationOptions {
  store: StoreApi<SessionState>;
  engine: Pick<Engine, "onEvent" | "status" | "onStatusChange">;
}

/** Connect the desktop store and engine to the notification rules shared with NSH. */
export function createNotifier(options: NotifierOptions): () => void {
  const { store, engine } = options;
  return createNotificationFeed<SessionSummary>({
    ...options,
    viewer: () => selectViewerUserId(store.getState()),
    title: (summary) => sessionTitle(summary, store.getState().transcripts),
    t: (key, values) => t(key, values ?? {}),
    engine: {
      status: () => engine.status(),
      onStatusChange: (handler) => engine.onStatusChange?.(handler) ?? (() => {}),
      onEvent: (handler) => engine.onEvent((event) => {
        if (event.type === "session.event" || event.type === "mention.state") handler(event);
      }),
    },
  });
}

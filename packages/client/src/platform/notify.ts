import type { NotificationRequest, NotificationSink } from "../notifications/notifier.js";
import { hasTauriBridge } from "../store/credentials.js";

/** What the host emits when one of its notifications is clicked. Mirrors `ACTIVATED_EVENT` in `notify.rs`. */
const ACTIVATED_EVENT = "cadre://notification-activated";

/**
 * The desktop's notifications, through the host (`cadre_notify` in `src-tauri/src/notify.rs`).
 *
 * The host, not the page, decides whether the window is in front: it reads the native window's
 * focus and visibility, where `document.hasFocus()` would be the webview's own belief. Falls back
 * to the browser's where there is no IPC (`pnpm dev`, the scenario harness), as `openExternal` does.
 */
export function createTauriNotificationSink(): NotificationSink {
  const fallback = createWebNotificationSink();
  return {
    async show(request, onlyInBackground) {
      if (!hasTauriBridge()) return fallback.show(request, onlyInBackground);
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke<boolean>("cadre_notify", {
        id: request.id,
        title: request.title,
        body: request.body,
        onlyInBackground,
      });
    },
    async setBadgeCount(count) {
      if (!hasTauriBridge()) return fallback.setBadgeCount?.(count);
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().setBadgeCount(count > 0 ? count : undefined);
    },
    async requestPermission() {
      // The host asks the OS itself, on the first notification it posts; there is no prompt to
      // raise from here.
      if (!hasTauriBridge()) return fallback.requestPermission?.();
    },
    onActivated(handler) {
      if (!hasTauriBridge()) return fallback.onActivated(handler);
      let disposed = false;
      let unlisten: (() => void) | undefined;
      void import("@tauri-apps/api/event").then(async ({ listen }) => {
        const off = await listen<string>(ACTIVATED_EVENT, (event) => handler(event.payload));
        if (disposed) off();
        else unlisten = off;
      }).catch((error: unknown) => {
        console.warn("[cadre] notification clicks will not route", error);
      });
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
  };
}

/**
 * The browser's notifications, for a tab. Needs the permission the browser asks for, which it will
 * only prompt for from a user gesture — so Settings asks when the reader picks a mode that posts.
 */
export function createWebNotificationSink(): NotificationSink {
  const handlers = new Set<(id: string) => void>();
  const supported = () => typeof window !== "undefined" && "Notification" in window;
  const inFront = () =>
    typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();
  return {
    async show(request: NotificationRequest, onlyInBackground: boolean) {
      if (!supported()) return;
      if (onlyInBackground && inFront()) return;
      if (Notification.permission !== "granted") return;
      const notification = new Notification(request.title, { body: request.body, tag: request.id });
      notification.onclick = () => {
        window.focus();
        notification.close();
        for (const handler of handlers) handler(request.id);
      };
    },
    async setBadgeCount(count) {
      const badge = navigator as Navigator & { setAppBadge?(count: number): Promise<void>; clearAppBadge?(): Promise<void> };
      if (count > 0) await badge.setAppBadge?.(count);
      else await badge.clearAppBadge?.();
    },
    async requestPermission() {
      if (!supported() || Notification.permission !== "default") return;
      await Notification.requestPermission();
    },
    onActivated(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
  };
}

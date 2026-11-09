/**
 * The installable-app half of the phone entry: the service worker, and the two facts the install
 * hint needs about the page it is running in.
 *
 * The worker is registered **only on a secure origin** (`isSecureContext`), which is also the only
 * place a browser will let it run -- and only from a build, never from `vite dev`, where a cached
 * shell would serve yesterday's modules over the dev server's hot ones.
 */
export function registerServiceWorker(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  if (!window.isSecureContext || import.meta.env?.DEV === true) return;
  const register = () => {
    navigator.serviceWorker.register("/mobile-sw.js", { scope: "/" }).catch((error: unknown) => {
      // Diagnosis only: the app works without the worker, it just cannot be opened offline.
      console.warn("[cadre] service worker registration failed", error);
    });
  };
  // The caller runs after the settings and credentials have resolved, by which time `load` has
  // usually fired already -- a listener alone would then never run.
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}

/** Already launched from the home screen, so there is nothing left to offer. */
export function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true || window.matchMedia?.("(display-mode: standalone)").matches === true;
}

/**
 * iOS or iPadOS, where no browser offers an install prompt of its own: the only way onto the home
 * screen is the Share sheet, so the hint has to say so in words. Every iOS browser has that entry
 * since iOS 16.4, not only Safari. iPadOS reports itself as a Mac, hence the touch check.
 */
export function isIos(userAgent = navigator.userAgent, touchPoints = navigator.maxTouchPoints): boolean {
  return /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1);
}

/** Chromium's install prompt, held until the reader asks for it. Not in TypeScript's DOM lib. */
export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

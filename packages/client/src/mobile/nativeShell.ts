/**
 * What the installed app gets from its native shell that a browser tab does not: the OS telling it
 * that it is back in front, the Android Back button, and a status bar laid over the page.
 *
 * Every plugin is loaded on demand and only inside the app, so this module is inert in a browser and
 * in tests. Returns a disposer.
 */
export async function startNativeShell(hooks: {
  /** The app returned to the foreground. */
  onResume: () => void;
  /** Back was pressed: undo the top-most transient thing and return true, or return false. */
  onBack: () => boolean;
}): Promise<() => void> {
  const { Capacitor } = await import("@capacitor/core");
  if (!Capacitor.isNativePlatform()) return () => undefined;
  const { App } = await import("@capacitor/app");
  const handles = [
    await App.addListener("resume", () => hooks.onResume()),
    await App.addListener("backButton", () => {
      if (hooks.onBack()) return;
      // Minimised rather than exited: under foreground-only the reader expects to come back to the
      // chat they left, and an exit would start the app cold.
      void App.minimizeApp();
    }),
  ];
  try {
    // Under the status bar, like the PWA's `viewport-fit=cover`: the header's own safe-area padding
    // is what places the toolbar, on both platforms the same way.
    const { StatusBar } = await import("@capacitor/status-bar");
    await StatusBar.setOverlaysWebView({ overlay: true });
  } catch { /* a status bar that cannot be overlaid still leaves a usable app */ }
  return () => {
    for (const handle of handles) void handle.remove();
  };
}

/**
 * Android Back, in the order a reader expects: an open dialog or menu first, then the drawer. Both
 * already close on Escape, so this sends one rather than reaching into either. False when nothing
 * transient is open, so the shell can minimise the app instead.
 */
export function closeTopmostTransient(doc: Document = document): boolean {
  // Base UI marks an open popup with a bare `data-open` (not Radix's `data-state="open"`).
  const open = doc.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open], [role="menu"][data-open]')
    ?? doc.querySelector('#mobile-drawer[data-open="true"]');
  if (open === null) return false;
  const target = (doc.activeElement as HTMLElement | null) ?? doc.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  return true;
}

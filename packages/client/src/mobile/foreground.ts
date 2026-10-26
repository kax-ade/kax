/**
 * Call `onResume` when the page comes back to the foreground after being hidden for a while.
 *
 * A phone suspends a backgrounded page's timers and its OS kills the page's sockets soon after, so
 * on return the connection is probably gone and the transport's own heartbeat may not notice for
 * the better part of a minute. This is the signal that tells it to check now
 * (`Engine.resume`). In the installed app the Capacitor `resume` event will feed the same callback;
 * in a browser tab and the home-screen app, `visibilitychange` is what there is.
 *
 * `minHiddenMs` keeps a glance at the notification shade, or switching tabs and straight back, from
 * costing a probe and a data-channel renegotiation: the OS does not kill sockets that quickly.
 * Returns the unsubscribe.
 */
export function onForeground(
  onResume: () => void,
  { minHiddenMs = 5_000, doc = document, now = () => Date.now() }: {
    minHiddenMs?: number;
    doc?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
    now?: () => number;
  } = {},
): () => void {
  let hiddenAt = doc.visibilityState === "hidden" ? now() : undefined;
  const changed = (): void => {
    if (doc.visibilityState === "hidden") {
      hiddenAt ??= now();
      return;
    }
    const since = hiddenAt;
    hiddenAt = undefined;
    if (since !== undefined && now() - since >= minHiddenMs) onResume();
  };
  doc.addEventListener("visibilitychange", changed);
  return () => doc.removeEventListener("visibilitychange", changed);
}

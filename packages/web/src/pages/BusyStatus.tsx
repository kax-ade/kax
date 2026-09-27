/**
 * The words a busy submit button shows, said to a screen reader too.
 *
 * The button's label changes to "Signing in..." while it is disabled, but a disabled button has no
 * focus to announce from, so a screen-reader user hears nothing between pressing it and the result.
 * This region is **always mounted** -- a live region that appears already holding its text is
 * usually not read -- and empty while idle, as the desktop sign-in steps' regions are.
 */
export function BusyStatus({ busy, text }: { busy: boolean; text: string }) {
  return (
    <span className="sr-only" role="status" aria-live="polite">
      {busy ? text : ""}
    </span>
  );
}

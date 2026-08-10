import { useEffect, useState } from "react";
import { isWorkbenchStarted, workbenchStarting } from "./host.js";

/**
 * Whether there is a workbench to talk to, as a **value that changes** rather than a sample.
 *
 * Every React surface that reaches into VS Code used to test `isWorkbenchStarted()` at the top of a
 * mount effect and return early when it said no. That was sound only while the entry started the
 * workbench before rendering; with the start deferred off the first-paint path the answer at mount
 * time is no, and an effect that returns early never runs again - which is how the sidebar and the
 * editor came up permanently empty. See `markWorkbenchStarting` in `host.ts`.
 *
 * Listing this in an effect's dependencies is what makes the effect run a second time once the
 * workbench is up. It is a one-way latch: nothing retracts a started workbench, and a *failed* start
 * leaves it false, which is the same inert behaviour those surfaces already had.
 *
 * A **retry** after a failed start is picked up by the remount, not by this: it waits on the attempt
 * that was current when it mounted, and `retryWorkbench` bumps the `App` key on success precisely
 * because the part-attach effects have already run and swallowed their rejections. So the latch is
 * re-evaluated from scratch, by which time the flag is true.
 *
 * False forever where nobody promised a start (jsdom unit tests), so a component under test still
 * never imports the service graph.
 */
export function useWorkbenchStarted(): boolean {
  const [started, setStarted] = useState(isWorkbenchStarted);

  useEffect(() => {
    if (started) return;
    const pending = workbenchStarting();
    if (!pending) return;
    let cancelled = false;
    void pending.then(() => {
      // `isWorkbenchStarted()`, not `true`: the promise settles for a start that *failed* as well as
      // one that worked, and only the flag knows which.
      if (!cancelled) setStarted(isWorkbenchStarted());
    });
    return () => {
      cancelled = true;
    };
  }, [started]);

  return started;
}

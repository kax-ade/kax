import { useEffect, useRef } from "react";
import { useWorkbenchStarted } from "../workbench/useWorkbenchStarted.js";
import { cn } from "../lib/utils.js";

/** `sidebar` and `editor` are the only two parts we mount. See services.ts. */
export type WorkbenchPartName = "sidebar" | "editor";

/**
 * A React-positioned wrapper that VS Code fills.
 *
 * React renders the wrapper and **nothing inside it**; the effect appends a slot
 * element and hands that to `attachPart`. Because React never renders children
 * for this node, reconciliation cannot remove the part - the same property that
 * makes portal hosts safe, applied in reverse.
 *
 * The effect is StrictMode-safe: the cleanup detaches the part and removes the
 * slot, and a second mount attaches a fresh one. `attachWorkbenchPart` awaits
 * `workbenchReady()`, so an unmount that lands before the await resolves is
 * handled by the `cancelled` flag rather than by leaving a part attached to a
 * detached wrapper.
 *
 * **`started` is a dependency, not a precondition.** The entry starts the workbench off the
 * first-paint path, so the first run of this effect happens while there is nothing to attach to; a
 * plain early return then left the part empty for the life of the page, which is a window with no
 * chat list and no editor in it. See `useWorkbenchStarted`.
 */
export function WorkbenchPart({
  name,
  className,
  ariaLabel,
}: {
  name: WorkbenchPartName;
  className?: string;
  ariaLabel?: string;
}) {
  const wrapper = useRef<HTMLDivElement>(null);
  const started = useWorkbenchStarted();

  useEffect(() => {
    const element = wrapper.current;
    // No workbench (jsdom unit tests, the scenario index page): render the empty
    // box and stop. Importing services.js is what would drag the VS Code graph in.
    if (!element || !started) return;
    let cancelled = false;
    let slot: { dispose(): void } | undefined;
    import("../workbench/services.js")
      .then((module) => module.attachWorkbenchPart(name, element))
      .then((attached) => {
        if (cancelled) {
          attached.dispose();
          return;
        }
        slot = attached;
      })
      .catch(() => {
        // A part that fails to attach leaves an empty box rather than a blank
        // window; the layout assertions in e2e/workbench.spec.ts are what catch it,
        // and `main.tsx` reports the start failure this would follow from.
      });
    return () => {
      cancelled = true;
      slot?.dispose();
    };
  }, [name, started]);

  return <div ref={wrapper} aria-label={ariaLabel} data-workbench-part={name} className={cn("cadre-part-host", className)} />;
}

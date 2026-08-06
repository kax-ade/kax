import type { ReactElement, ReactNode } from "react";
import { Button } from "./ui/button.js";

/**
 * The two local-mode failure states (§4.6.2).
 *
 * This component owns layout and copy only: it must contain **no** platform detection, no
 * process logic and no import from `platform/*` or `daemon/*`. Capability belongs to the
 * caller, which supplies it through `actions` (§4.6.3) - that is the designated seam for the
 * companion bundled-daemon spec's "Start a daemon" button, so that addition stays purely
 * additive. `onRetry` is this component's only behaviour.
 */
export function DaemonUnavailable({
  variant,
  url,
  reason,
  onRetry,
  actions,
  diagnosed,
}: {
  /** `no-daemon`: nothing answered at `url`. `failed`: the attempt failed with a stated reason. */
  variant: "no-daemon" | "failed";
  /** The `daemonUrl` that was tried - shown in both variants so a mistyped setting explains itself. */
  url: string;
  /** Rendered verbatim; required for `failed`, absent for `no-daemon`. */
  reason?: string;
  onRetry: () => void;
  /** Reserved seam for caller-supplied capability (§4.6.3). */
  actions?: ReactNode;
  /**
   * Set when the caller knows *why* nothing answered and is reporting it through `actions`.
   * The variant is chosen from connection state, which cannot tell "no daemon here" from "a daemon
   * could not start", so without this a port held by something else is headed "Nothing answered"
   * and told to run `cadre up` — which would fail on the same port. Suppresses the invitation, not
   * the URL: a mistyped setting still has to explain itself.
   */
  diagnosed?: boolean;
}): ReactElement {
  const noDaemon = variant === "no-daemon" && diagnosed !== true;

  return (
    <section
      aria-label="daemon unavailable"
      className="mx-auto flex h-full max-w-xl flex-col justify-center px-6 py-10"
    >
      <div className="rounded-md border border-border bg-card p-6 shadow-lg">
        <h1 className="font-display text-xl font-semibold tracking-tight">
          {noDaemon ? "No daemon reachable" : "Couldn't connect to the daemon"}
        </h1>

        {noDaemon ? (
          <p className="mt-2 text-sm text-muted-foreground">
            CADRE drives agents through a <span className="font-mono">cadred</span> daemon on this
            machine. Nothing answered at:
          </p>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">Tried to connect to:</p>
        )}

        <p className="mt-2 select-all rounded-md border border-border bg-background px-3 py-2 font-mono text-sm">
          {url}
        </p>

        {noDaemon ? (
          <div className="mt-4">
            <p className="text-sm text-muted-foreground">Start one in a terminal:</p>
            <p className="mt-2 select-all rounded-md border border-border bg-background px-3 py-2 font-mono text-sm">
              cadre up
            </p>
          </div>
        ) : null}

        {!noDaemon && reason !== undefined ? (
          <p className="mt-3 text-sm text-muted-foreground">{reason}</p>
        ) : null}

        <div className="mt-5 flex flex-wrap gap-2">
          <Button type="button" aria-label="retry daemon connection" onClick={onRetry}>
            Retry
          </Button>
          {actions}
        </div>
      </div>
    </section>
  );
}

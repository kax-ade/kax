import type { ReactElement, ReactNode } from "react";
import { Trans } from "react-i18next";
import { useT } from "../i18n/index.js";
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
  canManageDaemon,
  onOpenSettings,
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
   * Whether this app can run the daemon itself, passed down rather than detected - this component
   * still imports nothing from `platform/*` or `daemon/*` (§4.6.3).
   *
   * It decides *which advice is true*, not merely which is nicer. Where the app owns a daemon it
   * can start, sending the user to a terminal contradicts the Start button sitting beside the
   * text; where it does not (the web build), `cadre up` is the only thing that works and stays.
   */
  canManageDaemon?: boolean;
  /** The route into Settings, offered in place of the terminal hint when the app can manage one. */
  onOpenSettings?: () => void;
  /**
   * Set when the caller knows *why* nothing answered and is reporting it through `actions`.
   * The variant is chosen from connection state, which cannot tell "no daemon here" from "a daemon
   * could not start", so without this a port held by something else is headed "Nothing answered"
   * and told to run `cadre up` — which would fail on the same port. Suppresses the invitation, not
   * the URL: a mistyped setting still has to explain itself.
   */
  diagnosed?: boolean;
}): ReactElement {
  const t = useT();
  const noDaemon = variant === "no-daemon" && diagnosed !== true;

  return (
    <section
      aria-label={t("connection.daemonUnavailable.sectionAria")}
      className="mx-auto flex h-full max-w-xl flex-col overflow-y-auto px-6 py-10 [&>*:first-child]:mt-auto [&>*:last-child]:mb-auto"
    >
      <div className="surface-pop rounded-md bg-card p-6 shadow-lg">
        <h1 className="font-display text-xl font-semibold tracking-tight">
          {noDaemon
            ? t("connection.daemonUnavailable.titleNoDaemon")
            : t("connection.daemonUnavailable.titleFailed")}
        </h1>

        {noDaemon ? (
          <p className="mt-2 text-sm text-muted-foreground">
            {/* `Trans` rather than two `t()` calls either side of the mono span: the sentence has to
                stay one translatable unit, and where `cadred` falls inside it is the translator's
                decision, not this file's. */}
            <Trans
              i18nKey="connection.daemonUnavailable.noDaemonBody"
              components={{ mono: <span className="font-mono" /> }}
            />
          </p>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">{t("connection.daemonUnavailable.failedLead")}</p>
        )}

        <p className="mt-2 select-all rounded-md bg-background px-3 py-2 font-mono text-sm [overflow-wrap:anywhere]">
          {url}
        </p>

        {noDaemon && canManageDaemon === true ? (
          <p className="mt-4 text-sm text-muted-foreground">
            {t("connection.daemonUnavailable.manageHint")}
          </p>
        ) : null}

        {noDaemon && canManageDaemon !== true ? (
          <div className="mt-4">
            <p className="text-sm text-muted-foreground">{t("connection.daemonUnavailable.terminalHint")}</p>
            <p className="mt-2 select-all rounded-md bg-background px-3 py-2 font-mono text-sm [overflow-wrap:anywhere]">
              cadre up
            </p>
          </div>
        ) : null}

        {!noDaemon && reason !== undefined ? (
          <p className="mt-3 break-words text-sm text-destructive">{reason}</p>
        ) : null}

        <div className="mt-5 flex flex-wrap gap-2">
          <Button type="button" aria-label={t("connection.daemonUnavailable.retryAria")} onClick={onRetry}>
            {t("connection.daemonUnavailable.retry")}
          </Button>
          {noDaemon && canManageDaemon === true && onOpenSettings !== undefined ? (
            <Button type="button" variant="outline" aria-label={t("connection.daemonUnavailable.openSettingsAria")} onClick={onOpenSettings}>
              {t("connection.daemonUnavailable.openSettings")}
            </Button>
          ) : null}
          {actions}
        </div>
      </div>
    </section>
  );
}

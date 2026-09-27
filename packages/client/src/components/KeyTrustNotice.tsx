import { useState, type ReactElement } from "react";
import { useLocalDaemonControls } from "../daemon/context.js";
import { useT } from "../i18n/index.js";
import { Button } from "./ui/button.js";

/** How many refusals to list before summarising the rest as a count. */
const SHOWN = 3;

/**
 * "This machine refused to hand keys to a device" (#924).
 *
 * The engine seals every session key to the device keys the relay lists for the owner and for each
 * sharee. Since #924 it seals only to a device the account's root certified, checked against a root
 * this machine pinned. When it refuses one -- an uncertified device the relay listed, or an account
 * whose root no longer matches the pin -- the person who owns this machine is the one who has to
 * hear about it, because the refusal is either a device that needs signing in again or a relay that
 * is misbehaving.
 *
 * # Why the local status poll, and nothing over the relay
 *
 * The lines come from `daemon.info`'s `bindings[].trustAlerts`, read through
 * `useLocalDaemonControls` -- a loopback probe of the engine on this machine. That is owner-only by
 * construction, and it is the right channel for this in particular: what is being reported may be
 * the relay itself, so the relay must not be the messenger.
 *
 * # Dismissal
 *
 * Keyed on the exact set of lines, so dismissing hides what was read and a new refusal brings the
 * notice back. Nothing is gated on it: the engine has already refused, which is the enforcement.
 */
export function KeyTrustNotice(): ReactElement | null {
  const t = useT();
  const daemon = useLocalDaemonControls();
  const [dismissed, setDismissed] = useState<string | null>(null);
  // Expanded for one set of refusals only: a new set starts collapsed again.
  const [expandedFor, setExpandedFor] = useState<string | null>(null);

  const alerts = daemon.available
    ? (daemon.status?.info?.bindings ?? []).flatMap((binding) => binding.trustAlerts ?? [])
    : [];
  const key = alerts.join("\n");
  if (alerts.length === 0 || dismissed === key) return null;

  return (
    <div
      role="alert"
      aria-label={t("connection.keyTrust.ariaLabel")}
      className="m-2 rounded-md bg-warn/10 px-3 py-2 text-xs"
    >
      <p className="font-medium text-foreground">{t("connection.keyTrust.title")}</p>
      <p className="mt-1 text-muted-foreground">{t("connection.keyTrust.body")}</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-4 font-mono text-xs break-words text-muted-foreground">
        {(expandedFor === key ? alerts : alerts.slice(0, SHOWN)).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {alerts.length > SHOWN && expandedFor !== key ? (
        // A way to read the rest, not only a count of it.
        <Button type="button" size="xs" variant="ghost" className="mt-1 px-1 text-muted-foreground" onClick={() => setExpandedFor(key)}>
          {t("connection.keyTrust.more", { count: alerts.length - SHOWN })}
        </Button>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button type="button" size="xs" variant="ghost" onClick={() => setDismissed(key)}>
          {t("connection.keyTrust.dismiss")}
        </Button>
      </div>
    </div>
  );
}

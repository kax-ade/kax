import { useEffect, useId, useState } from "react";
import { Loader2, MonitorUp } from "lucide-react";
import { useT } from "../i18n/index.js";
import { RELAY_OFFLINE_TOOLTIP, useRelayOffline } from "./relayOffline.js";
import { Button } from "./ui/button.js";
import { Tooltip } from "./ui/tooltip.js";

/**
 * The one control that turns "I joined this server" into "I can work on my own box" (#51).
 *
 * Deliberately **not** a machine row. Until this succeeds the relay has no machine record and no
 * liveness to report, so placing the offer beside ONLINE/OFFLINE machines makes an unregistered box
 * look like an unreachable one. This callout is setup UI: it explains the missing step, performs it,
 * and disappears when the real machine arrives in the roster.
 *
 * Split from `MachineSpawnButton` rather than folded into it because the two share nothing but the
 * icon. That one opens a dialog synchronously against an id it already has; this one runs a network
 * round trip, can fail with a sentence worth reading, and has no id until it succeeds. One component
 * doing both would be a component whose every branch is `pending ? … : …`.
 */
export function AddThisMachineCallout({
  busy,
  error,
  needsTrustedConsent = false,
  consentScope,
  onAdd,
}: {
  /** True while *any* enrolment is in flight — the hook holds one busy latch for the app. */
  busy: boolean;
  /** The CLI's actionable refusal, kept beside and associated with the control that caused it. */
  error: string | null;
  /** When `true`, requires explicit owner consent before enrolling into a trusted workspace (#981). */
  needsTrustedConsent?: boolean;
  /** Workspace/server identity; changing it resets the trusted-relay consent checkbox (#981). */
  consentScope?: string;
  onAdd: () => Promise<void>;
}) {
  const t = useT();
  const errorId = useId();
  const [clicked, setClicked] = useState(false);
  const [trustedConsent, setTrustedConsent] = useState(false);
  useEffect(() => {
    setTrustedConsent(false);
  }, [consentScope]);
  const inFlight = busy || clicked;
  const relayOffline = useRelayOffline();
  const blocked = inFlight || relayOffline || (needsTrustedConsent && !trustedConsent);

  return (
    <aside
      aria-label={t("session.chatList.addThisMachinePrompt")}
      className="mx-1 mb-2 grid gap-2 rounded-md border border-border bg-muted/30 p-2"
    >
      <div className="flex gap-2">
        <MonitorUp className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0">
          <p className="text-xs font-medium">{t("session.chatList.addThisMachinePrompt")}</p>
          <p className="text-xs text-muted-foreground">
            {t("session.chatList.addThisMachineDetail")}
          </p>
        </div>
      </div>
      {needsTrustedConsent ? (
        <label className="flex items-start gap-2 text-2xs leading-4 text-muted-foreground">
          <input
            type="checkbox"
            className="mt-0.5 shrink-0"
            checked={trustedConsent}
            onChange={(event) => setTrustedConsent(event.target.checked)}
          />
          <span>{t("project.workspaceDialog.trustedConsentLabel")}</span>
        </label>
      ) : null}
      <Tooltip
        label={
          relayOffline
            ? t(RELAY_OFFLINE_TOOLTIP)
            : inFlight ? t("session.chatList.addingThisMachine") : t("session.chatList.addThisMachineTitle")
        }
        anchorClassName="w-full"
      >
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={t("session.chatList.addThisMachineAria")}
          aria-describedby={[error === null ? undefined : errorId, relayOffline ? `${errorId}-offline` : undefined].filter(Boolean).join(" ") || undefined}
          disabled={blocked}
          // Still only about the click that is in flight: an unreachable relay is unavailable, not busy.
          aria-busy={inFlight}
          className="w-full"
          onClick={() => {
            setClicked(true);
            // Cleared either way: a refusal leaves the callout on screen with its error beneath it,
            // and a button that stayed disabled would make the retry impossible.
            void onAdd().finally(() => setClicked(false));
          }}
        >
          {inFlight ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
          {inFlight ? t("session.chatList.addingThisMachine") : t("session.chatList.addThisMachineCta")}
        </Button>
      </Tooltip>
      {/* Said, not only hovered: a disabled Button takes neither pointer nor focus. */}
      {relayOffline ? <p id={`${errorId}-offline`} className="text-xs text-muted-foreground">{t(RELAY_OFFLINE_TOOLTIP)}</p> : null}
      {inFlight ? (
        <span className="sr-only" role="status" aria-live="polite">
          {t("session.chatList.addingThisMachine")}
        </span>
      ) : null}
      {error !== null ? (
        <p id={errorId} role="alert" className="text-xs leading-4 text-destructive">
          {error}
        </p>
      ) : null}
    </aside>
  );
}

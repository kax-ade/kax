import { WifiOff } from "lucide-react";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { selectBoundLocalMachineId, selectRelayOffline } from "../store/context.js";
import { machineRosterIsStale } from "../relay/registry.js";
import { relativeTime } from "./session-list.js";
import { Button } from "./ui/button.js";

/**
 * **The one place a relay outage is stated.**
 *
 * A persistent bar rather than a `WorkbenchProblems` entry, and the distinction is the point: a
 * problem is dismissible and describes something that *failed once*, while this is a state the whole
 * window is in. It must not be possible to dismiss the explanation for why half the controls are
 * grey — a reader who did would be left with a screen that had quietly stopped offering things and
 * no way to find out why. It supersedes the "machine list could not be loaded" notice, which said a
 * smaller version of the same thing about one fetch.
 *
 * Three things, in the order a reader needs them: what is wrong, how old what they are looking at
 * is, and whether there is anything still working. That last line is why the bar mentions this
 * machine at all — "everything is broken" and "everything except the box you are sitting at is
 * broken" call for different next actions.
 *
 * **Local contexts never render it.** There is no relay to be disconnected from, which is the rule
 * that keeps a relay failure off the machine the user is in front of (see `relayScoped`).
 */
export function RelayOfflineBar() {
  const t = useT();
  const controller = useController();
  const offline = useSessionState(selectRelayOffline);
  const relayUrl = useSessionState((s) => s.contexts.get(s.active.contextId)?.relayUrl);
  const takenAt = useSessionState((s) => s.snapshotTakenAt);
  const bound = useSessionState(selectBoundLocalMachineId);

  // Before the hooks' results are used, never before the hooks themselves.
  if (!offline) return null;

  /*
    The host, not the whole URL. This names *which* relay for a reader who is on more than one, and
    a scheme and port would be noise in a sentence about the network being down. A url this client
    cannot parse contributes nothing rather than throwing - the bar has more important things to say.
  */
  let host = "";
  if (relayUrl !== undefined) {
    try {
      host = new URL(relayUrl).host;
    } catch {
      host = relayUrl;
    }
  }

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 border-b border-border bg-card px-4 py-2 text-sm"
      data-testid="relay-offline-bar"
    >
      <WifiOff className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 break-words">
        <span className="font-medium">{t("connection.relayOffline.title")}</span>
        {host === "" ? "" : ` — ${host}`}
        {" · "}
        {takenAt === undefined
          ? t("connection.relayOffline.noSnapshot")
          : t("connection.relayOffline.asOf", { when: relativeTime(new Date(takenAt).toISOString()) })}
        {" "}
        <span className="text-muted-foreground">
          {bound === undefined
            ? t("connection.relayOffline.localUnreachable")
            : t("connection.relayOffline.localStillWorks")}
        </span>
      </span>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        aria-label={t("connection.relayOffline.retryAria")}
        className="shrink-0 text-primary-ink hover:text-primary-ink"
        onClick={() => {
          /*
            Both halves of coming back, because either can be the one that is stuck.

            The registry's snapshot is what refills the roster and what reports `online`; the redial
            is what brings the transport back. A button that did only the first would leave a client
            whose pool had given up showing a live roster it could not reach, and one that did only
            the second would leave the bar up over a working connection.
          */
          machineRosterIsStale();
          void controller.reconnect?.();
        }}
      >
        {t("connection.relayOffline.retry")}
      </Button>
    </div>
  );
}

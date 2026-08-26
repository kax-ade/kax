import { useCallback, useState } from "react";
import { useController } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { useMachineAccessState, useMachineReadOnlyReason } from "../MachinePermissionIcon.js";
import { Button } from "../ui/button.js";

/**
 * **Why this page of machine settings is the way it is** — one line above the controls.
 *
 * Said once at the top rather than as a tooltip on each control, because a page of greyed-out
 * buttons with nothing beside it reads as a broken page rather than as a permission. Extracted from
 * the two settings sections that were each rendering their own `<p role="status">`, so they cannot
 * drift on what a state is called or on which of them offers the retry.
 *
 * Four things it can say, matching {@link useMachineAccessState}:
 *
 * - nothing, when the relay said `write` or there is no relay in front of this machine;
 * - "your access here is read-only", and "you have no access here" — two refusals, said as
 *   themselves, because calling the second one "read-only" describes a permission the relay did not
 *   grant and contradicts the badge on that machine's own row;
 * - "we do not know", **with a retry**, when the fetch failed or answered without mentioning this
 *   machine. The page is locked in that state, and a lock with no way out is a dead end: the access
 *   fetch has no automatic retry on purpose (see `refreshMachineAccess`), so the surface that is
 *   inconvenienced by the missing answer is the one that asks again;
 * - "checking…", while the first fetch is in flight. The page stays *editable* then, and this line
 *   is the only thing on screen that tells the two open pages apart.
 */
export function MachineAccessNotice({ machineId, className }: { machineId: string; className?: string }) {
  const t = useT();
  const controller = useController();
  const state = useMachineAccessState(machineId);
  const reason = useMachineReadOnlyReason(machineId);
  const [asking, setAsking] = useState(false);

  const retry = useCallback(() => {
    setAsking(true);
    /*
      No `catch` that shows anything: `refreshMachineAccess` swallows its own failure and leaves the
      status at `failed`, so a retry that fails again lands the reader back on this exact sentence.
      Reporting it twice — once as the standing state and once as an error — would say the same
      thing in two voices.
    */
    void controller.refreshMachineAccess().finally(() => { setAsking(false); });
  }, [controller]);

  if (reason === undefined) return null;

  return (
    <div className={className}>
      <p role="status" className="text-xs text-muted-foreground">
        {t(reason)}
      </p>
      {state === "unknown" ? (
        <Button variant="outline" size="sm" className="mt-1" disabled={asking} onClick={retry}>
          {t("machine.settings.accessRetry")}
        </Button>
      ) : null}
    </div>
  );
}

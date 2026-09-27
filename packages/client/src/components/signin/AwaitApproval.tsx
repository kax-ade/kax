import { useEffect, useRef, useState } from "react";
import { deviceSas } from "../../crypto/device-sas.js";
import { defaultDeps, type EnrolmentDeps } from "../../relay/enrolment.js";
import { useT } from "../../i18n/index.js";
import type { JoinedServer } from "../../store/context.js";

/**
 * The joiner's half of adding a machine: this device's code, and a wait.
 *
 * # What is on screen and why it is only two things
 *
 * A six-digit code, and a sentence saying to go and approve this machine somewhere you are already
 * signed in. There is no button, because there is nothing for this machine to *send*: it has already
 * registered its public key, and a device with a registered key and no wrap of the account root **is
 * the request**. Adding a "request access" button would need a second piece of server state saying
 * the same thing as the first, and the two would eventually disagree.
 *
 * The code is computed here, from this device's own public key. It is never received from the relay
 * and never sent to it -- a code that crossed the network would be a code the relay chose, which is
 * precisely the substitution the comparison exists to catch. The user reads it off this screen and
 * checks it against the digits beside the Approve button on the other machine.
 *
 * # Why it polls rather than waits for a push
 *
 * The relay has no event for "somebody approved you". The wrap simply appears at
 * `GET /auth/recovery/wrap/{deviceId}`, so the only way to notice is to look -- and until slice 4
 * nothing looked at all, which is the whole reported defect: an approved device kept demanding a
 * recovery code because the consuming half of enrolment had no caller.
 *
 * Every few seconds rather than every few hundred milliseconds. The other end of this is a human
 * walking to another machine and reading six digits, so the interval that matters is theirs; a tight
 * poll would only spend the relay's budget to shave time off a wait dominated by a person.
 */
const POLL_MS = 4_000;

export interface AwaitApprovalProps {
  server: JoinedServer;
  /** Called once with the unlocked membership, the moment an approval is found. */
  onApproved: (server: JoinedServer) => void;
  fetchImpl?: typeof fetch;
  /**
   * The read, injected for the reason the rest of this flow injects: it opens with the relay's
   * challenge/verify handshake and then opens a sealed box, both of which need real tweetnacl --
   * under jsdom that is the foreign-realm `Uint8Array` refusal. What this component owns is the
   * polling and the code on screen.
   */
  claimImpl?: EnrolmentDeps["claimApproval"];
  /** Milliseconds between polls. Tests and screenshots set it; nothing else should. */
  pollMs?: number;
}

export function AwaitApproval({
  server,
  onApproved,
  fetchImpl,
  claimImpl,
  pollMs = POLL_MS,
}: AwaitApprovalProps) {
  const t = useT();
  const [problem, setProblem] = useState("");

  /*
   * `onApproved` in a ref, and the effect deliberately does not depend on it.
   *
   * A parent that passes an inline arrow -- which `SignInDialog` does -- gives a new function every
   * render, and an effect depending on it would tear down and restart the poll on each one. The
   * result is either a poll that never gets to fire or one that fires far more often than `pollMs`,
   * neither visible in a screenshot.
   */
  const notify = useRef(onApproved);
  notify.current = onApproved;

  const claim = useRef(claimImpl);
  claim.current = claimImpl;

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function look(): Promise<void> {
      try {
        const impl = claim.current ?? defaultDeps(fetchImpl).claimApproval;
        const approved = await impl(server, fetchImpl ?? fetch);
        if (cancelled) return;
        if (approved) {
          notify.current(approved);
          return;
        }
        setProblem("");
      } catch (err) {
        if (cancelled) return;
        /*
         * Reported, and the poll keeps going. A failed look is the ordinary consequence of a relay
         * blip or a token that has just expired, and stopping would leave this screen waiting
         * forever for something it is no longer checking -- the one failure a person cannot tell
         * apart from "nobody has approved me yet".
         */
        setProblem(err instanceof Error ? err.message : String(err));
      }
      // Scheduled after the answer, not on an interval: an interval would stack a second request on
      // top of a slow one, and a queue of them behind a relay that is merely slow.
      if (!cancelled) timer = setTimeout(() => void look(), pollMs);
    }

    void look();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [server, fetchImpl, pollMs]);

  return (
    <div className="grid gap-3 rounded-md border border-border bg-background p-4">
      <div>
        <h2 className="font-display text-sm font-semibold">{t("signin.awaitApproval.title")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("signin.awaitApproval.body")}</p>
      </div>
      <div className="grid gap-1">
        <span className="text-xs text-muted-foreground">{t("signin.awaitApproval.codeLabel")}</span>
        {/* Tabular figures and wide tracking: the whole job of this string is to be read out digit
            by digit and compared against another screen. */}
        <span
          className="font-mono text-2xl tabular-nums tracking-widest"
          data-testid="await-approval-sas"
        >
          {deviceSas(server.userId, server.publicKey)}
        </span>
      </div>
      <p role="status" className="text-xs text-muted-foreground">{t("signin.awaitApproval.waiting")}</p>
      {problem !== "" && <p role="alert" className="text-xs text-destructive">{problem}</p>}
    </div>
  );
}

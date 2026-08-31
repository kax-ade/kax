import { useEffect, useRef, useState } from "react";
import { parseServerInvite } from "../../relay/invite.js";
import { probeRelay, type RelayProbe } from "../../relay/version.js";
import { BUILD_VERSION } from "../../platform/buildVersion.js";
import { useT } from "../../i18n/index.js";

/**
 * The step immediately before a password is typed, as a hook.
 *
 * This is not a connectivity check. The origin it blesses is the origin that receives the
 * password — see relay/version.ts for what `probeRelay` refuses and why — so everything here is
 * about the address on screen staying the address that gets joined.
 *
 * It lived inside `RelayStep` until the sign-in flow grew a second way in. Two screens probe
 * now: the one where an address is typed, and the one that probes a relay it was handed (the
 * official relay on open, or a relay already in the store being re-authenticated). Copying the
 * logic across would have copied the two bugs the generation counter below exists to prevent,
 * both of which are invisible on screen and end with a password sent to the wrong host.
 */
export type RelayProbeControls = {
  /** A probe is in flight. Every button that could start a second one reads this. */
  checking: boolean;
  /** One sentence naming the thing the user can change, or `""`. */
  problem: string;
  /**
   * A cleartext relay that answered, waiting on the user rather than refused outright.
   *
   * Held as the *landed* origin the probe reported, not the raw box, because that is the one the
   * second probe has to be aimed at and the one the warning has to name — an `http://` address
   * that redirected somewhere else has already stopped being what was typed.
   */
  insecure: { url: string; host: string } | null;
  /** Probe an address. Resolves through `onResolved` if the relay is acceptable. */
  check: (target: string) => Promise<void>;
  /** The second probe, with the user's cleartext consent attached. */
  continueInsecure: () => Promise<void>;
  /** Retract a standing warning and disown any probe still running. */
  retract: () => void;
};

export function useRelayProbe({
  onResolved,
  fetchImpl,
}: {
  onResolved: (relayUrl: string) => void;
  fetchImpl?: typeof fetch;
}): RelayProbeControls {
  const t = useT();
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState("");
  const [insecure, setInsecure] = useState<{ url: string; host: string } | null>(null);

  /*
   * Which probe is allowed to speak. Bumped by every probe *and* by every edit to the address.
   *
   * Consent has to be about the address on screen, and without this it is not. A probe of
   * `http://a.test` that lands after the box has been retyped to `b.test` would otherwise raise
   * its warning anyway, and "Continue anyway" would then join `a.test` -- an address the user
   * changed their mind about, behind a warning naming a host the form no longer shows. Bumping
   * on edit means an answer to a question nobody is asking any more is dropped rather than
   * displayed, which is the only safe direction for a control whose whole job is a decision.
   */
  const attempt = useRef(0);

  function retract(): void {
    attempt.current += 1;
    setInsecure(null);
  }

  /*
   * Leaving the screen disowns its probe, and this is not merely tidiness.
   *
   * `onResolved` is the caller's parent's `setStep`, which outlives this component -- so a probe
   * that answers after the user has walked away is a probe that still moves the dialog. The
   * sequence a review found: the official relay is being contacted, the user follows the footer
   * line to the address box, the official probe then lands and replaces the box they are typing
   * in with the official relay's password form. The other direction is worse -- an in-flight
   * `continueInsecure` would restore a cleartext relay the user had just navigated away from,
   * which is a consent decision being reinstated without them.
   *
   * The generation counter already had the vocabulary for this; it was only ever bumped by
   * *edits*, and an unmount is the same event ("nobody is asking this question any more").
   *
   * **Only the ref, and no `setState`.** A cleanup that also cleared `insecure` would be a write
   * to a component that is going away.
   *
   * Note what this does *not* do: it does not cancel the request. It drops the answer, which is
   * the part that can act.
   */
  useEffect(() => () => { attempt.current += 1; }, []);

  async function check(target: string): Promise<void> {
    const id = (attempt.current += 1);
    setChecking(true);
    setProblem("");
    setInsecure(null);
    try {
      // The invite link is unwrapped before the probe, not after: `probeRelay` refuses a query or a
      // fragment outright (a base url with either is not a base url), so `cadre://join?relay=...`
      // would be rejected as malformed rather than followed to the server it names.
      const invite = parseServerInvite(target);
      if ("problem" in invite) {
        setProblem(invite.problem);
        return;
      }
      const result = await probeRelay(invite.relayUrl, { fetchImpl, clientVersion: BUILD_VERSION });
      if (attempt.current !== id) return;
      if (result.kind === "ok") {
        onResolved(result.url);
        return;
      }
      /*
       * Cleartext is the one refusal with a way past it, and it is a question rather than a
       * sentence: self-hosted relays on a LAN, a box behind a VPN, a staging deployment with
       * no certificate yet are all real, and refusing them outright only taught people to
       * give up. What it is *not* is a thing to wave through -- so the address moves to a
       * warning that says what is actually at risk, and continuing takes a second click.
       */
      if (result.kind === "insecure") {
        setInsecure({ url: result.url, host: hostOf(result.url) });
        return;
      }
      // The parsed origin, not the raw box: an invite link's `host` is `join`, and naming that in
      // a failure sentence would point the reader at a host that does not exist.
      setProblem(explain(t, result, invite.relayUrl));
    } finally {
      setChecking(false);
    }
  }

  /**
   * The second probe: same origin, with the user's answer attached.
   *
   * Re-probed rather than resolved straight from the warning, because the first probe stopped
   * at the cleartext check and never read the body -- so nothing yet knows whether the thing
   * on the other end is a CADRE relay at all. Everything else it refuses, it still refuses.
   */
  async function continueInsecure(): Promise<void> {
    const accepted = insecure;
    if (!accepted) return;
    const id = (attempt.current += 1);
    setChecking(true);
    setProblem("");
    try {
      const result = await probeRelay(accepted.url, {
        fetchImpl,
        clientVersion: BUILD_VERSION,
        allowInsecure: true,
      });
      // Retyping the address mid-probe withdraws the consent that started it, so this one
      // joins nothing -- same rule as `check`, and it matters more here because the call it
      // is holding back is the one that hands over an origin.
      if (attempt.current !== id) return;
      if (result.kind === "ok") {
        onResolved(result.url);
        return;
      }
      setInsecure(null);
      setProblem(explain(t, result, accepted.url));
    } finally {
      setChecking(false);
    }
  }

  return { checking, problem, insecure, check, continueInsecure, retract };
}

/**
 * One sentence per outcome, each naming the thing the user can change.
 *
 * The distinctions exist because the remedies differ: a typo, someone else's server, and an
 * out-of-date app are three different problems and only one of them is worth retrying.
 */
function explain(
  t: ReturnType<typeof useT>,
  result: Exclude<RelayProbe, { kind: "ok" }>,
  target: string,
): string {
  const host = hostOf(target);
  switch (result.kind) {
    case "malformed":
      return result.detail;
    // Reached only from `continueInsecure`, where the user has already said yes and the probe
    // refused anyway -- which under `allowInsecure` means the origin changed under it.
    case "insecure":
      return t("signin.relayStep.errorInsecure", { host });
    case "unreachable":
      return t("signin.relayStep.errorUnreachable", { host });
    case "not-cadre":
      return t("signin.relayStep.errorNotCadre", { host });
    case "incompatible":
      return t("signin.relayStep.errorIncompatible", {
        host,
        version: BUILD_VERSION,
        minimum: result.minClientVersion,
      });
  }
}

export function hostOf(raw: string): string {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`).host || raw;
  } catch {
    return raw;
  }
}

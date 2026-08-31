import { useEffect, useRef } from "react";
import { useRelayProbe, hostOf } from "./useRelayProbe.js";
import { InsecureRelayNotice } from "./InsecureRelayNotice.js";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";

/**
 * A relay the user did not type, probed without being asked to press anything.
 *
 * Two paths arrive here and neither has an address to collect: the official relay, which the
 * build carries, and a relay already in the store being re-authenticated (`RelayAuthRequired`
 * passes `initialRelayUrl`). Both used to land on the chooser, where the address was either
 * preselected or prefilled and the one thing left to do was press `Continue` on a decision
 * nobody was making.
 *
 * **The probe is not skipped, only moved.** It is what stands between a password and an origin
 * that is out of date, not a relay, or reachable only in the clear; the official URL being baked
 * in at build time makes it trustworthy, not current. Dropping it would turn "this app needs at
 * least 0.4.0" into whatever `POST /auth/login` happened to answer.
 *
 * So this screen renders only states on the way somewhere: checking, a failure with a way to
 * retry, or the cleartext question. Success calls `onResolved` and the parent moves to the
 * password form, which is what the user came for and — for the official relay on a working
 * network — what they see after one `GET /version`.
 */
export function RelayCheckStep({
  relayUrl,
  onResolved,
  fetchImpl,
}: {
  relayUrl: string;
  onResolved: (relayUrl: string) => void;
  fetchImpl?: typeof fetch;
}) {
  const t = useT();
  const { checking, problem, insecure, check, continueInsecure } = useRelayProbe({
    onResolved,
    fetchImpl,
  });

  /*
   * One automatic probe per address, and the ref is what makes it one.
   *
   * StrictMode mounts every component twice in development -- effect, cleanup, effect -- so a
   * bare `useEffect` fires two probes of the same origin, and `useRelayProbe`'s generation
   * counter then disowns the *first*, which is the one whose answer arrives. That is not a
   * correctness problem here (the second answers too) but it is two requests and two chances to
   * flicker, and on a slow relay the visible one is the later.
   *
   * Keyed on the URL rather than a bare boolean so that a parent switching relays under this
   * component still probes the new one. Nothing does that today -- `SignInDialog` remounts by
   * step -- and a guard that silently stops probing the moment somebody reuses the component is
   * exactly the kind of thing that reads as a network failure.
   */
  const probed = useRef<string | null>(null);
  useEffect(() => {
    if (probed.current === relayUrl) return;
    probed.current = relayUrl;
    void check(relayUrl);
    // `check` is deliberately absent from the deps: it is recreated every render, because it
    // closes over the probe's own state, so depending on it would re-probe on every render.
    // The ref is the guard, and it is a stronger one than a dep list would be.
  }, [relayUrl]);

  const host = hostOf(relayUrl);

  return (
    <div className="grid gap-4">
      {insecure ? (
        <InsecureRelayNotice
          host={insecure.host}
          checking={checking}
          onContinue={() => void continueInsecure()}
        />
      ) : null}

      {problem ? (
        <>
          <p className="text-sm text-destructive" role="alert">
            {problem}
          </p>
          <div>
            {/* Focused when it arrives: it is the only action on the screen, and without it the
                initial focus Radix handed to the footer line stays there. */}
            <Button type="button" autoFocus disabled={checking} onClick={() => void check(relayUrl)}>
              {checking ? t("signin.relayStep.checking") : t("signin.relayStep.retryCta")}
            </Button>
          </div>
        </>
      ) : null}

      {/*
        * The waiting line, and the only thing on screen in the common case.
        *
        * It names the host rather than saying "Checking...", because this screen is the one the
        * user did not ask for: on the official path it is the first thing the dialog shows, and
        * a bare spinner over no context reads as the app being slow rather than as one request
        * to a named server. Suppressed once there is something to read instead -- a warning and
        * a "checking" line at once would be two answers to one question.
        */}
      {problem === "" && insecure === null ? (
        <div className="flex items-center gap-3 py-2" role="status">
          <span className="h-2 w-2 animate-pulse rounded-full bg-primary" aria-hidden />
          <span className="text-sm text-muted-foreground">
            {t("signin.relayStep.checkingRelay", { host })}
          </span>
        </div>
      ) : null}
    </div>
  );
}

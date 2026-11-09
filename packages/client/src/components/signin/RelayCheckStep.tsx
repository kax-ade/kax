import { useEffect } from "react";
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
   * One automatic probe per address, and the dependency list is what makes it one.
   *
   * A `useRef` "have I probed this yet" guard was the first version of this, and it was the
   * wrong instrument -- because `useRelayProbe` now disowns its probe on unmount, and StrictMode
   * runs effect, cleanup, effect against **one** component instance with its refs intact. So the
   * rehearsal's cleanup invalidated the only probe the ref would ever allow, and the second
   * effect returned early: no probe, no error, "Contacting official.test..." for ever. That is
   * the same silent shape as `SignInDialog`'s `live` ref, which shipped inverted for exactly
   * this reason, so it gets a StrictMode case of its own in the tests.
   *
   * `[relayUrl]` alone is enough for the real requirement -- a re-render does not re-probe, and
   * a genuinely different address does. In development it costs a second request that is then
   * dropped, which is what StrictMode costs every effect in the app.
   *
   * `check` is deliberately absent. It is recreated every render, so listing it would re-probe
   * on each one; the closure captured at mount holds `fetchImpl` and `onResolved`, and both are
   * stable for the lifetime of a step (the parent's `onResolved` only calls `setStep`). What it
   * also captures is `t`, so an error raised across a language change is phrased in the old one
   * until the retry -- accepted, and cheaper than keeping every dependency in a ref.
   */
  useEffect(() => {
    void check(relayUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one probe per address; `check` is absent on purpose, see above
  }, [relayUrl]);

  const host = hostOf(relayUrl);

  return (
    <div className="grid gap-4">
      {/*
        * Announced, not focused, and the difference is deliberate.
        *
        * `InsecureRelayNotice` carries `role="alert"`, so a screen reader is told about it
        * whether or not focus moves. Moving focus onto "Continue anyway" would put a stray Enter
        * or Space one keystroke away from granting cleartext consent -- and this control exists
        * precisely because continuing should take a deliberate second click. A review suggested
        * focusing it; that is the one place in this dialog where the convenient thing is the
        * wrong thing.
        */}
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
          <span className="h-2 w-2 animate-pulse rounded-full bg-primary-ink" aria-hidden />
          <span className="min-w-0 text-sm text-muted-foreground [overflow-wrap:anywhere]">
            {t("signin.relayStep.checkingRelay", { host })}
          </span>
        </div>
      ) : null}
    </div>
  );
}

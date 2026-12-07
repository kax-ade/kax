import { FormEvent, useEffect, useRef, useState } from "react";
import { ApiError, loginEmail, registerEmail, setToken } from "../api.js";
import { describeFailure, isAltchaRefusal } from "../api-errors.js";
import { useEmailVerification } from "../auth-config.js";
import { EXPIRY_MARGIN_MS, solveForRegistration, type AltchaState } from "../altcha.js";
import { useT } from "../i18n.js";
import { nextPath, rememberPendingNext } from "../next.js";
import { LegalLinks } from "./LegalLinks.js";
import { reclaimPath } from "./Reclaim.js";
import { BusyStatus } from "./BusyStatus.js";

/**
 * The relay's own minimum, enforced by `registerRequest.valid()` in `accounts_writes.go`
 * (`jsLength(r.Password) >= 8`) and by the desktop form. Named once for the reason
 * `CredentialsStep` names it once: the hint, the message and the button all read this number, and
 * interpolating it keeps the advertised and the enforced length from drifting across two catalogs.
 */
const MIN_PASSWORD_LENGTH = 8;

type Done =
  /** Verification is on: the account exists and cannot log in until the link is clicked. */
  | { kind: "check-email" }
  /** Verification is off and the account exists, but logging in with it failed. Not "try again": that is a 409. */
  | { kind: "created-log-in" };

export function Register({ navigate }: { navigate: (path: string) => void }): JSX.Element {
  const t = useT();
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  /*
   * Whether the password box has been left. The rule is "too short" the whole way to being long
   * enough, so a message keyed on the value alone would redden the field on the first keystroke and
   * stay red for seven more. Blur is where the user says they are done; after that the message
   * follows the value live. A non-empty confirmation is the same signal, because a password manager
   * can fill every box without a blur ever happening. Mirrors the desktop form (#316).
   */
  const [passwordLeft, setPasswordLeft] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The last refusal was a taken address, which is where reclaiming it is the answer (#880). */
  const [taken, setTaken] = useState(false);
  // Reclaiming a taken address needs mail; a deployment that sends none does not offer it.
  const verifying = useEmailVerification();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Done | null>(null);
  const doneRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);

  /*
   * The proof of work, fetched and solved when the page opens (#745).
   *
   * One challenge solved at mount is normally finished long before the form is filled, so the user
   * never waits on it. `attempt` re-runs the effect, which is what a refused or stale proof needs.
   *
   * The proof is **kept across a failed submit** when the failure happened inside the relay's
   * register transaction -- a taken address, most commonly -- because the relay spends a solution in
   * that same transaction and a failure rolls the spend back (`consumeAltcha`'s comment in
   * accounts_writes.go). Asking for a second puzzle there would cost the user seconds for nothing.
   * A failure *after* the commit (the verification mail failing to send, a 500) leaves it spent;
   * the next submit is then refused as `altcha expired`, which fetches a fresh one.
   */
  const [altcha, setAltcha] = useState<AltchaState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  /*
   * The solve is started *and aborted* per attempt. Without the abort, a refresh left the previous
   * search running to its end on the main thread (up to a million digests) beside the new one --
   * twice the work for one proof, spent while the user waits.
   */
  useEffect(() => {
    const controller = new AbortController();
    setAltcha({ status: "loading" });
    solveForRegistration(fetch, Date.now, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setAltcha(next);
      },
      // A challenge that could not be fetched from a relay that gates registration: the same
      // recoverable "could not complete the check" as a search that found nothing. Caught here
      // because a rejection escaping a detached promise leaves the state at "loading" forever --
      // a register button disabled for good with no reason given.
      () => {
        if (!controller.signal.aborted) setAltcha({ status: "failed" });
      },
    );
    return () => controller.abort();
  }, [attempt]);

  /*
   * A proof is only good until its salt expires, and the relay's TTL is ten minutes -- long enough
   * that somebody who opens this page, goes to find their password manager and comes back gets a
   * guaranteed `altcha expired` on their first submit, having done nothing wrong.
   *
   * The desktop dialog arms the same timer off the same `expiresAt`; here it starts the refresh
   * rather than merely flagging staleness, because this page has nothing else to do and the user
   * should never have to know a proof expired.
   */
  useEffect(() => {
    if (altcha.status !== "ready" || altcha.expiresAt === null) return;
    const remaining = altcha.expiresAt - EXPIRY_MARGIN_MS - Date.now();
    if (remaining <= 0) {
      refreshAltcha();
      return;
    }
    const timer = setTimeout(refreshAltcha, remaining);
    return () => clearTimeout(timer);
  }, [altcha]);

  const refreshAltcha = () => setAttempt((n) => n + 1);

  /* Empty is not wrong: an empty confirmation is not a mismatch, and an empty password is not too
     short. Both would otherwise announce errors under fields the user has not reached. */
  const mismatch = confirmation !== "" && confirmation !== password;
  const tooShort =
    (passwordLeft || confirmation !== "") && password !== "" && password.length < MIN_PASSWORD_LENGTH;
  const canSubmit =
    email.trim() !== "" &&
    displayName.trim() !== "" &&
    password.length >= MIN_PASSWORD_LENGTH &&
    confirmation === password;
  const proofPending = altcha.status === "loading" || altcha.status === "solving";
  const proofBroken = altcha.status === "failed" || altcha.status === "stale";

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!canSubmit || proofPending || proofBroken) return;
    setBusy(true);
    setError(null);
    setTaken(false);
    try {
      const result = await registerEmail({
        email: email.trim(),
        password,
        displayName: displayName.trim(),
        // Only when there is one. A relay with no key configured is sent no member at all, and
        // `decodeRegisterRequest` reads it as optional for exactly that deployment.
        ...(altcha.status === "ready" ? { altcha: altcha.payload } : {}),
      });
      if (result.emailVerificationRequired) {
        rememberPendingNext(nextPath());
        setDone({ kind: "check-email" });
        return;
      }
      // Verification is off, so the account is usable now and the password is still in this
      // component. Log in with it rather than landing the user on a welcome page that offers to
      // register them again -- which is what navigating to `next` without a token used to do.
      try {
        const session = await loginEmail({ email: email.trim(), password });
        setToken(session.token);
      } catch {
        setDone({ kind: "created-log-in" });
        return;
      }
    } catch (err) {
      // Recoverable and not the user's fault, whichever of the three it was: the remedy the user
      // can take is the same -- a fresh challenge -- and it is already being fetched when the
      // sentence appears.
      if (err instanceof ApiError && isAltchaRefusal(err.failure)) refreshAltcha();
      /*
       * `altcha required` while the page believes the relay asks for no proof: the challenge route
       * answered 501 and the register route demands one. That is two replicas disagreeing about
       * `ALTCHA_HMAC_KEY` -- a rolling deploy, or one misconfigured instance, which
       * services/api/internal/server/altcha.go describes -- and a refresh will usually land on the
       * same keyless replica again. "A check is being prepared" would be false, so say what is
       * true: the relay is not in a state to register anyone right now.
       */
      if (
        err instanceof ApiError &&
        err.failure.status === 400 &&
        err.failure.code === "altcha required" &&
        altcha.status === "disabled"
      ) {
        setError(t("error.altchaUnavailable"));
        return;
      }
      if (err instanceof ApiError && err.failure.status === 409) setTaken(true);
      // A 400 that is not a proof refusal is `bad request`: the relay's own validation, which this
      // form mirrors for the password but not for the address format.
      setError(describeFailure(t, err, { generic: "register.failed", badRequest: "register.invalid" }));
      return;
    } finally {
      setBusy(false);
    }
    // **Outside the `try`**, after the account exists and the token is stored. `navigate` is
    // `pushState`, which throws on a URL it will not accept; inside the `try` that lands in the
    // `catch` above and tells a signed-in user their registration failed -- the defect `next.ts`
    // fixes for Login, and which Register only appeared to avoid while it was inside the inner
    // `try` instead.
    navigate(nextPath());
  }

  if (done) {
    return (
      <main className="shell">
        <section className="panel">
          <h1>{t("register.title")}</h1>
          {/*
            * Focused, not merely announced: the form and the button that had focus have just
            * unmounted, so without this a keyboard or screen-reader user is dropped at the top of
            * the document with no indication that anything happened.
            */}
          <p className="success" role="status" tabIndex={-1} ref={doneRef}>
            {done.kind === "check-email" ? t("register.checkEmail") : t("register.createdLogIn")}
          </p>
          <div className="actions">
            <button type="button" onClick={() => navigate(`/login?next=${encodeURIComponent(nextPath())}`)}>
              {t("register.backToLogin")}
            </button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("register.title")}</h1>
        <p>{t("register.lede")}</p>
        <form onSubmit={submit} noValidate>
          <label>
            {t("register.email")}
            <input
              autoFocus
              autoComplete="email"
              type="email"
              aria-required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          <label>
            {t("register.displayName")}
            <input
              autoComplete="name"
              aria-required
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
            />
          </label>
          <label>
            {t("register.password")}
            <input
              autoComplete="new-password"
              type="password"
              aria-required
              aria-describedby="register-password-hint register-password-problem"
              aria-invalid={tooShort || undefined}
              value={password}
              onBlur={() => setPasswordLeft(true)}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          {/*
            * Two paragraphs, because the rule and the breach reach a screen reader by different
            * routes. The rule is static and read when the field takes focus; it must not be live,
            * or it would re-announce while the password is typed. It empties while the breach is
            * shown so the number is not printed twice. The breach is live because it becomes true
            * after the user has moved on, and it is mounted empty from first paint because a live
            * region that arrives together with its text is commonly not announced. Same as the
            * desktop form (#316).
            */}
          <p id="register-password-hint" className="hint">
            {tooShort ? "" : t("register.passwordHint", { minimum: MIN_PASSWORD_LENGTH })}
          </p>
          <p id="register-password-problem" className="error" aria-live="polite">
            {tooShort ? t("register.passwordTooShort", { minimum: MIN_PASSWORD_LENGTH }) : ""}
          </p>
          <label>
            {t("register.confirmPassword")}
            <input
              autoComplete="new-password"
              type="password"
              aria-required
              aria-describedby="register-confirm-problem"
              aria-invalid={mismatch || undefined}
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
            />
          </label>
          {/* Polite and constant-text, so it is announced when the mismatch begins and not again
              until it ends -- never per keystroke (#335). */}
          <p id="register-confirm-problem" className="error" aria-live="polite">
            {mismatch ? t("register.passwordMismatch") : ""}
          </p>
          {/*
            * The proof of work, as one line of status. Nothing to solve for a human, so nothing to
            * show but whether it is done -- and against a relay that asks for none, nothing at all.
            * Live, because it changes while the user is typing elsewhere and it is the reason the
            * button is disabled.
            */}
          {/* The same always-mounted region either way, so the change is still announced; a failed
              check is drawn as an error, while an expired proof (renewable) stays a hint. */}
          <p className={altcha.status === "failed" ? "error" : "hint"} aria-live="polite" data-testid="altcha-status">
            {proofPending ? t("register.proofPending") : proofBroken ? t("register.proofFailed") : ""}
          </p>
          {/*
            * Outside the region above, and that is deliberate: a button inside a live region is
            * re-announced with every change to it. The sentence is what has to be heard.
            */}
          {proofBroken ? (
            <p>
              <button className="secondary" type="button" onClick={refreshAltcha}>
                {t("register.proofRetry")}
              </button>
            </p>
          ) : null}
          {/* `role="alert"`: a refusal after a deliberate submit, once per attempt, not a keystroke. */}
          {error ? <div className="error" role="alert">{error}</div> : null}
          {taken && verifying ? (
            <p>
              <a href="/reclaim" onClick={(event) => { event.preventDefault(); navigate(reclaimPath(email)); }}>
                {t("register.reclaim")}
              </a>
            </p>
          ) : null}
          {/* Above the button, so it is read before the click that agrees to it (#753). */}
          <LegalLinks navigate={navigate} variant="consent" />
          <button type="submit" disabled={busy || proofPending || proofBroken || !canSubmit}>
            {busy ? t("register.submitting") : t("register.submit")}
          </button>
          <BusyStatus busy={busy} text={t("register.submitting")} />
        </form>
        <div className="actions">
          <button className="secondary" type="button" onClick={() => navigate(`/login?next=${encodeURIComponent(nextPath())}`)}>
            {t("register.backToLogin")}
          </button>
        </div>
      </section>
    </main>
  );
}

import { FormEvent, useEffect, useRef, useState } from "react";
import { confirmReclaim, requestReclaim } from "../api.js";
import { describeFailure } from "../api-errors.js";
import { useEmailVerification } from "../auth-config.js";
import { useT } from "../i18n.js";
import { BusyStatus } from "./BusyStatus.js";

/** Where the register and sign-in pages send a person, with the address they already typed. */
export function reclaimPath(email: string): string {
  const address = email.trim();
  return address === "" ? "/reclaim" : `/reclaim?email=${encodeURIComponent(address)}`;
}

/** Register's minimum, which the relay applies to a reclaim's password too. */
const MIN_PASSWORD_LENGTH = 8;

/**
 * `/reclaim`: taking an address back from an unconfirmed sign-up somebody else made with it (#880).
 *
 * Two pages at one path, decided by the query string:
 *
 * - **No token**: ask for a link. `?email=` prefills the address, so the register and sign-in
 *   pages can send a person here with what they already typed. The relay's answer is the same
 *   whatever the address holds, so the sentence after it has to be true in every case.
 * - **`#token=`**: the mailed link. Choose a password and a display name; the unconfirmed sign-up
 *   is replaced by an account with them.
 *
 * The token is in the fragment, which a browser sends to no server and puts in no `Referer`, so it
 * reaches neither an access log nor this page's own asset requests. It is read once and then taken
 * out of the address bar, so it does not linger in history or get copied along with the URL. A
 * reload loses it; the mailed link still works until it is used.
 */
export function Reclaim({ navigate }: { navigate: (path: string) => void }): JSX.Element {
  const [token, setToken] = useState(tokenInFragment);
  /*
   * A link opened over this very page -- pasted into the address bar of a tab already on
   * `/reclaim` -- changes only the fragment: no reload, no remount, and the router tracks the path
   * alone. `hashchange` is the one signal, so the token is re-read on it, and a new token replaces
   * an old one.
   */
  useEffect(() => {
    const update = () => {
      const next = tokenInFragment();
      if (!next) return;
      setToken(next);
      // Here and not only in the effect below: the same link opened twice leaves the state as it
      // was, so the effect would not run again and the token would stay in the address bar.
      history.replaceState(history.state, "", "/reclaim");
    };
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  useEffect(() => {
    if (token && location.hash !== "") history.replaceState(history.state, "", "/reclaim");
  }, [token]);
  // Keyed by the token, so a second link starts a fresh form rather than inheriting the first's.
  return token ? <ReclaimConfirm key={token} token={token} navigate={navigate} /> : <ReclaimRequest navigate={navigate} />;
}

function tokenInFragment(): string | null {
  return new URLSearchParams(location.hash.replace(/^#/, "")).get("token");
}

function ReclaimRequest({ navigate }: { navigate: (path: string) => void }): JSX.Element {
  const t = useT();
  const [email, setEmail] = useState(() => new URLSearchParams(location.search).get("email") ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const sentRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (sent) sentRef.current?.focus();
  }, [sent]);
  // No mail, no link to send: the form would answer "a link is on its way" and nothing would come.
  const verifying = useEmailVerification();

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (email.trim() === "") return;
    setBusy(true);
    setError(null);
    try {
      await requestReclaim(email.trim());
      setSent(true);
    } catch (err) {
      setError(describeFailure(t, err, { generic: "reclaim.requestFailed", badRequest: "reclaim.invalidEmail" }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("reclaim.title")}</h1>
        {verifying === null ? (
          <p className="hint" role="status">{t("reclaim.checking")}</p>
        ) : verifying === false ? (
          // Nothing is offered until the answer is in: a form shown meanwhile could be submitted
          // and answer "a link is on its way" on a deployment that sends no mail.
          <p role="status">{t("reclaim.unavailable")}</p>
        ) : sent ? (
          // Focused for the reason Register's confirmation is: the form has just unmounted.
          <p className="success" role="status" tabIndex={-1} ref={sentRef}>
            {t("reclaim.sent")}
          </p>
        ) : (
          <>
            <p>{t("reclaim.lede")}</p>
            <form onSubmit={submit}>
              <label>
                {t("reclaim.email")}
                <input
                  autoFocus
                  autoComplete="email"
                  type="email"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>
              {error ? <div className="error" role="alert">{error}</div> : null}
              <button type="submit" disabled={busy || email.trim() === ""}>
                {busy ? t("reclaim.sending") : t("reclaim.send")}
              </button>
              <BusyStatus busy={busy} text={t("reclaim.sending")} />
            </form>
          </>
        )}
        <div className="actions">
          <button className="secondary" type="button" onClick={() => navigate("/login")}>
            {t("reclaim.backToLogin")}
          </button>
        </div>
      </section>
    </main>
  );
}

function ReclaimConfirm({ token, navigate }: { token: string; navigate: (path: string) => void }): JSX.Element {
  const t = useT();
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [passwordLeft, setPasswordLeft] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const doneRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);

  // The same rules, and the same timing of their announcements, as the register form (#316, #335).
  const mismatch = confirmation !== "" && confirmation !== password;
  const tooShort =
    (passwordLeft || confirmation !== "") && password !== "" && password.length < MIN_PASSWORD_LENGTH;
  const canSubmit =
    displayName.trim() !== "" && password.length >= MIN_PASSWORD_LENGTH && confirmation === password;

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await confirmReclaim({ token, password, displayName: displayName.trim() });
      setDone(true);
    } catch (err) {
      // 400 is a used or expired link (or, unreachably from this form, a malformed body); 409 is an
      // address a confirmed account holds, which `describeFailure` already says as "log in instead".
      setError(describeFailure(t, err, { generic: "reclaim.confirmFailed", badRequest: "reclaim.invalidToken" }));
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <main className="shell">
        <section className="panel">
          <h1>{t("reclaim.title")}</h1>
          <p className="success" role="status" tabIndex={-1} ref={doneRef}>
            {t("reclaim.done")}
          </p>
          <div className="actions">
            <button type="button" onClick={() => navigate("/login")}>{t("reclaim.logIn")}</button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("reclaim.title")}</h1>
        <p>{t("reclaim.confirmLede")}</p>
        <form onSubmit={submit} noValidate>
          <label>
            {t("reclaim.displayName")}
            <input
              autoFocus
              autoComplete="name"
              aria-required
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
            />
          </label>
          <label>
            {t("reclaim.password")}
            <input
              autoComplete="new-password"
              type="password"
              aria-required
              aria-describedby="reclaim-password-hint reclaim-password-problem"
              aria-invalid={tooShort || undefined}
              value={password}
              onBlur={() => setPasswordLeft(true)}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <p id="reclaim-password-hint" className="hint">
            {tooShort ? "" : t("register.passwordHint", { minimum: MIN_PASSWORD_LENGTH })}
          </p>
          <p id="reclaim-password-problem" className="error" aria-live="polite">
            {tooShort ? t("register.passwordTooShort", { minimum: MIN_PASSWORD_LENGTH }) : ""}
          </p>
          <label>
            {t("reclaim.confirmPassword")}
            <input
              autoComplete="new-password"
              type="password"
              aria-required
              aria-describedby="reclaim-confirm-problem"
              aria-invalid={mismatch || undefined}
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
            />
          </label>
          <p id="reclaim-confirm-problem" className="error" aria-live="polite">
            {mismatch ? t("register.passwordMismatch") : ""}
          </p>
          {error ? (
            <>
              <div className="error" role="alert">{error}</div>
              <div className="actions">
                <button type="button" className="secondary" onClick={() => navigate("/reclaim")}>
                  {t("reclaim.requestNewLink")}
                </button>
                <button type="button" className="secondary" onClick={() => navigate("/login")}>
                  {t("reclaim.backToLogin")}
                </button>
              </div>
            </>
          ) : null}
          <button type="submit" disabled={busy || !canSubmit}>
            {busy ? t("reclaim.submitting") : t("reclaim.submit")}
          </button>
          <BusyStatus busy={busy} text={t("reclaim.submitting")} />
        </form>
      </section>
    </main>
  );
}

import { FormEvent, useState } from "react";
import { loginEmail, setToken } from "../api.js";
import { useEmailVerification } from "../auth-config.js";
import { describeFailure } from "../api-errors.js";
import { useT } from "../i18n.js";
import { consumePendingNext, nextPath } from "../next.js";
import { LegalLinks } from "./LegalLinks.js";
import { reclaimPath } from "./Reclaim.js";
import { BusyStatus } from "./BusyStatus.js";
import { useAuthConfig } from "../auth-config.js";
import { ClerkButton, ClerkError } from "./Clerk.js";

export function Login({ navigate }: { navigate: (path: string) => void }): JSX.Element {
  const t = useT();
  const config = useAuthConfig();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Reclaim needs mail; a deployment that sends none does not offer it.
  const verifying = useEmailVerification();

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await loginEmail({ email: email.trim(), password });
      setToken(result.token);
    } catch (err) {
      // Every refusal is a sentence from the catalog, never the relay's own wire value: the relay
      // does not know the viewer's language, and "unauthorized" is not an instruction. See
      // api-errors.ts for the table and why the passthrough this replaced was wrong.
      setError(describeFailure(t, err, { generic: "login.failed" }));
      setBusy(false);
      return;
    }
    // Cleared before navigating rather than left to an unmount: `next` may name this very page, and
    // the router would then keep this component -- and a button stuck on "Logging in...".
    setBusy(false);
    // **Outside the `try`**, and validated. `navigate` is `pushState`, which throws on an
    // off-origin URL -- and it used to throw here, after the token was stored, into the `catch`
    // above, so a user who had just signed in was shown "login failed" (#751). `nextPath` falls
    // back to `/` for anything that is not this app's own path.
    const queryNext = nextPath();
    const pendingNext = consumePendingNext();
    navigate(queryNext !== "/" ? queryNext : pendingNext);
  }

  return (
    <main className="shell">
      {/* `data-email-verification` says when /auth/config has been applied, so a test can assert an
          absence after the decision rather than before it. */}
      <section className="panel" data-email-verification={verifying === null ? "pending" : verifying ? "on" : "off"}>
        <h1>{t("login.title")}</h1>
        <p>{t("login.lede")}</p>
        <ClerkError />
        {config?.clerkEnabled ? <ClerkButton /> : null}
        <form onSubmit={submit}>
          <label>
            {t("login.email")}
            <input autoFocus autoComplete="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
          </label>
          <label>
            {t("login.password")}
            <input autoComplete="current-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required />
          </label>
          {error ? <div className="error" role="alert">{error}</div> : null}
          <button type="submit" disabled={busy}>{busy ? t("login.submitting") : t("login.submit")}</button>
          <BusyStatus busy={busy} text={t("login.submitting")} />
        </form>
        <div className="actions">
          <button className="secondary" type="button" onClick={() => navigate(`/register?next=${encodeURIComponent(nextPath())}`)}>{t("login.createAccount")}</button>
        </div>
        {/* #880: somebody else registered this address and never confirmed it. */}
        {verifying ? (
          <p>
            <a href="/reclaim" onClick={(event) => { event.preventDefault(); navigate(reclaimPath(email)); }}>
              {t("login.reclaim")}
            </a>
          </p>
        ) : null}
        {/* The hosted relay's terms and notice, as the desktop sign-in shows them; nothing elsewhere. */}
        <LegalLinks navigate={navigate} variant="footer" />
      </section>
    </main>
  );
}

import { FormEvent, useState } from "react";
import { registerEmail } from "../api.js";
import { useT } from "../i18n.js";

function nextPath(): string {
  return new URLSearchParams(location.search).get("next") ?? "/";
}

export function Register({ navigate }: { navigate: (path: string) => void }): JSX.Element {
  const t = useT();
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await registerEmail({ email, password, displayName });
      if (result.emailVerificationRequired) setMessage(t("register.checkEmail"));
      else navigate(nextPath());
    } catch (err) {
      // See Login.tsx: the relay's own message is passed through untranslated.
      setError(err instanceof Error ? err.message : t("register.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("register.title")}</h1>
        <p>{t("register.lede")}</p>
        <form onSubmit={submit}>
          <label>
            {t("register.email")}
            <input autoComplete="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
          </label>
          <label>
            {t("register.displayName")}
            <input autoComplete="name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} required />
          </label>
          <label>
            {t("register.password")}
            <input autoComplete="new-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required />
          </label>
          {message ? <div className="success">{message}</div> : null}
          {error ? <div className="error">{error}</div> : null}
          <button type="submit" disabled={busy}>{busy ? t("register.submitting") : t("register.submit")}</button>
        </form>
        <div className="actions">
          <button className="secondary" type="button" onClick={() => navigate(`/login?next=${encodeURIComponent(nextPath())}`)}>{t("register.backToLogin")}</button>
        </div>
      </section>
    </main>
  );
}

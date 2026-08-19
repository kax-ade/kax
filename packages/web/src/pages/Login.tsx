import { FormEvent, useState } from "react";
import { loginEmail, setToken } from "../api.js";
import { useT } from "../i18n.js";

function nextPath(): string {
  return new URLSearchParams(location.search).get("next") ?? "/";
}

export function Login({ navigate }: { navigate: (path: string) => void }): JSX.Element {
  const t = useT();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await loginEmail({ email, password });
      setToken(result.token);
      navigate(nextPath());
    } catch (err) {
      // Only the fallback is translated. `err.message` comes from the relay, which does not know
      // the viewer's language; translating it here would mean keeping a copy of the server's error
      // strings in the page, which would rot silently the first time the server changed one.
      setError(err instanceof Error ? err.message : t("login.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("login.title")}</h1>
        <p>{t("login.lede")}</p>
        <form onSubmit={submit}>
          <label>
            {t("login.email")}
            <input autoComplete="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
          </label>
          <label>
            {t("login.password")}
            <input autoComplete="current-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required />
          </label>
          {error ? <div className="error">{error}</div> : null}
          <button type="submit" disabled={busy}>{busy ? t("login.submitting") : t("login.submit")}</button>
        </form>
        <div className="actions">
          <button className="secondary" type="button" onClick={() => navigate(`/register?next=${encodeURIComponent(nextPath())}`)}>{t("login.createAccount")}</button>
        </div>
      </section>
    </main>
  );
}

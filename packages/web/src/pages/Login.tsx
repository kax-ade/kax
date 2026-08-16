import { FormEvent, useState } from "react";
import { loginEmail, setToken } from "../api.js";

function nextPath(): string {
  return new URLSearchParams(location.search).get("next") ?? "/";
}

export function Login({ navigate }: { navigate: (path: string) => void }): JSX.Element {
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
      setError(err instanceof Error ? err.message : "login failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="shell">
      <section className="panel">
        <h1>Log in</h1>
        <p>Use your relay account to continue.</p>
        <form onSubmit={submit}>
          <label>
            Email
            <input autoComplete="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
          </label>
          <label>
            Password
            <input autoComplete="current-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required />
          </label>
          {error ? <div className="error">{error}</div> : null}
          <button type="submit" disabled={busy}>{busy ? "Logging in..." : "Log in"}</button>
        </form>
        <div className="actions">
          <button className="secondary" type="button" onClick={() => navigate(`/register?next=${encodeURIComponent(nextPath())}`)}>Create account</button>
        </div>
      </section>
    </main>
  );
}

import { FormEvent, useState } from "react";
import { registerEmail } from "../api.js";

function nextPath(): string {
  return new URLSearchParams(location.search).get("next") ?? "/";
}

export function Register({ navigate }: { navigate: (path: string) => void }): JSX.Element {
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
      if (result.emailVerificationRequired) setMessage("Check your email to verify your account.");
      else navigate(nextPath());
    } catch (err) {
      setError(err instanceof Error ? err.message : "registration failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="shell">
      <section className="panel">
        <h1>Register</h1>
        <p>Create an account for this relay.</p>
        <form onSubmit={submit}>
          <label>
            Email
            <input autoComplete="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
          </label>
          <label>
            Display name
            <input autoComplete="name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} required />
          </label>
          <label>
            Password
            <input autoComplete="new-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required />
          </label>
          {message ? <div className="success">{message}</div> : null}
          {error ? <div className="error">{error}</div> : null}
          <button type="submit" disabled={busy}>{busy ? "Creating..." : "Create account"}</button>
        </form>
        <div className="actions">
          <button className="secondary" type="button" onClick={() => navigate(`/login?next=${encodeURIComponent(nextPath())}`)}>Back to login</button>
        </div>
      </section>
    </main>
  );
}

import { useEffect, useState } from "react";
import { verifyEmail } from "../api.js";

export function Verify({ navigate }: { navigate: (path: string) => void }): JSX.Element {
  const [status, setStatus] = useState("Verifying...");

  useEffect(() => {
    const token = new URLSearchParams(location.search).get("token");
    if (!token) {
      setStatus("Missing verification token.");
      return;
    }

    verifyEmail(token)
      .then(() => setStatus("Email verified. You can now log in."))
      .catch((err) => setStatus(err instanceof Error ? err.message : "verification failed"));
  }, []);

  return (
    <main className="shell">
      <section className="panel">
        <h1>Verify email</h1>
        <p>{status}</p>
        <div className="actions">
          <button type="button" onClick={() => navigate("/login")}>Log in</button>
        </div>
      </section>
    </main>
  );
}

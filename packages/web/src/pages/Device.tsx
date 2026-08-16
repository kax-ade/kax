import { useEffect, useMemo, useState } from "react";
import { approveDevice, getToken } from "../api.js";

export function Device({ navigate }: { navigate: (path: string) => void }): JSX.Element {
  const userCode = useMemo(() => new URLSearchParams(location.search).get("user_code") ?? "", []);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!getToken()) {
      navigate(`/login?next=${encodeURIComponent(`/device?user_code=${userCode}`)}`);
    }
  }, [navigate, userCode]);

  async function approve(): Promise<void> {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await approveDevice(userCode);
      setMessage("Device approved. You can return to the app.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "approval failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="shell">
      <section className="panel">
        <h1>Approve device</h1>
        {userCode ? (
          <>
            <p>Confirm this code matches the device requesting access.</p>
            <p className="code">{userCode}</p>
            {message ? <div className="success">{message}</div> : null}
            {error ? <div className="error">{error}</div> : null}
            <div className="actions">
              <button type="button" onClick={approve} disabled={busy}>{busy ? "Approving..." : "Approve"}</button>
            </div>
          </>
        ) : (
          <p className="error">Missing device code.</p>
        )}
      </section>
    </main>
  );
}

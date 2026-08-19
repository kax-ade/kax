import { useEffect, useMemo, useState } from "react";
import { approveDevice, getToken } from "../api.js";
import { useT } from "../i18n.js";

export function Device({ navigate }: { navigate: (path: string) => void }): JSX.Element {
  const t = useT();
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
      setMessage(t("device.approved"));
    } catch (err) {
      // The relay's own message is passed through untranslated; see Login.tsx.
      setError(err instanceof Error ? err.message : t("device.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("device.title")}</h1>
        {userCode ? (
          <>
            <p>{t("device.confirm")}</p>
            {/* Not translated: the pairing code itself. */}
            <p className="code">{userCode}</p>
            {message ? <div className="success">{message}</div> : null}
            {error ? <div className="error">{error}</div> : null}
            <div className="actions">
              <button type="button" onClick={approve} disabled={busy}>{busy ? t("device.approving") : t("device.approve")}</button>
            </div>
          </>
        ) : (
          <p className="error">{t("device.missingCode")}</p>
        )}
      </section>
    </main>
  );
}

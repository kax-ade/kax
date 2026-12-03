import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, approveDevice, getToken, setToken } from "../api.js";
import { describeFailure } from "../api-errors.js";
import { useT } from "../i18n.js";

export function Device({ userCode, navigate }: { userCode: string; navigate: (path: string) => void }): JSX.Element {
  const t = useT();
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const active = useRef(false);

  const loginPath = `/login?next=${encodeURIComponent(`/device?user_code=${encodeURIComponent(userCode)}`)}`;

  // Leaving this code invalidates the approval's navigation and token side effects at commit.
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    if (!getToken()) navigate(loginPath);
  }, [navigate, loginPath]);

  async function approve(): Promise<void> {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await approveDevice(userCode);
      if (active.current) setMessage(t("device.approved"));
    } catch (err) {
      if (!active.current) return;
      if (err instanceof ApiError && err.failure.status === 401) {
        // The stored access token has expired -- they live five minutes (`DefaultAccessTokenTTL`)
        // and this page keeps no refresh token. The remedy is to sign in again and come back to
        // this code, which is exactly what the login page's `next` does; saying "unauthorized"
        // and leaving them here would strand them with a dead token.
        setToken(null);
        navigate(loginPath);
        return;
      }
      // `invalid request` (400) is the route's one answer for an unknown, expired and already-used
      // code alike, so it is not an oracle for which codes exist; it gets its own sentence.
      setError(describeFailure(t, err, { generic: "device.failed", badRequest: "device.invalidCode" }));
    } finally {
      if (active.current) setBusy(false);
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
            {/* Always mounted and filled in, because a status region that arrives together with its
                text is commonly not announced -- and approval happens with focus on the button. */}
            {/* One region for the whole exchange: the busy words while approving (the disabled
                button cannot announce them), then the outcome. */}
            {/* Neutral while approving: success green is the outcome's colour, not the wait's. */}
            <p className={message ? "success" : "hint"} role="status">{message ?? (busy ? t("device.approving") : "")}</p>
            {error ? <div className="error" role="alert">{error}</div> : null}
            <div className="actions">
              <button type="button" onClick={approve} disabled={busy || message !== null}>
                {busy ? t("device.approving") : t("device.approve")}
              </button>
            </div>
          </>
        ) : (
          <p className="error">{t("device.missingCode")}</p>
        )}
      </section>
    </main>
  );
}

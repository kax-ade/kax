import { useEffect, useState } from "react";
import { deleteAccount, getToken, setToken, tokenExpired, type BlockingWorkspace } from "../api.js";
import { ApiError } from "../api.js";
import { describeFailure } from "../api-errors.js";
import { useT } from "../i18n.js";
import { BusyStatus } from "./BusyStatus.js";

/**
 * Delete the signed-in account (#747): the web half of self-service deletion, beside the desktop
 * app's Settings › Account. The relay demands the account password for it, so the password field
 * *is* the confirmation, preceded by what will be deleted.
 */
export function Account({ navigate }: { navigate: (path: string) => void }): JSX.Element {
  const t = useT();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<BlockingWorkspace[] | null>(null);
  const [deleted, setDeleted] = useState(false);

  // Up front, not after the password has been typed: this page keeps a five-minute access token and
  // no refresh token, so an old one is common, and a 401 after the password would make the person
  // sign in and then type it again.
  useEffect(() => {
    if (deleted) return;
    const token = getToken();
    if (!token || tokenExpired(token)) {
      setToken(null);
      navigate(`/login?next=${encodeURIComponent("/account")}`);
    }
  }, [navigate, deleted]);

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setBlocked(null);
    try {
      const outcome = await deleteAccount(password);
      switch (outcome.kind) {
        case "deleted":
          setToken(null);
          setDeleted(true);
          return;
        case "password-required":
          setError(t("account.passwordRequired"));
          return;
        case "password-incorrect":
          setError(t("account.passwordIncorrect"));
          return;
        case "administrator":
          setError(t("account.administrator"));
          return;
        case "workspace-in-use":
          setBlocked(outcome.workspaces);
          return;
      }
    } catch (err) {
      if (err instanceof ApiError && err.failure.status === 401) {
        // The stored access token expired (they live five minutes and this page keeps no refresh
        // token): sign in again and come straight back, as the device page does.
        setToken(null);
        navigate(`/login?next=${encodeURIComponent("/account")}`);
        return;
      }
      setError(describeFailure(t, err, { generic: "account.failed" }));
    } finally {
      // Cleared on every path: a password has no business outliving the request it was for.
      setPassword("");
      setBusy(false);
    }
  }

  if (deleted) {
    return (
      <main className="shell">
        <section className="panel">
          <h1>{t("account.title")}</h1>
          <p className="success" role="status">{t("account.deleted")}</p>
          <div className="actions">
            <button type="button" onClick={() => navigate("/")}>{t("account.home")}</button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("account.title")}</h1>
        <p>{t("account.warning")}</p>
        <form onSubmit={submit}>
          <label>
            {t("account.password")}
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
          </label>
          {error ? <div className="error" role="alert">{error}</div> : null}
          {blocked ? (
            <div className="error" role="alert">
              <p>{t("account.blocked")}</p>
              <ul>
                {blocked.map((workspace) => (
                  <li key={workspace.id}>
                    {t("account.blockedItem", { name: workspace.name, reason: t(reasonKey(workspace.reason)) })}
                  </li>
                ))}
              </ul>
              <p>{t("account.blockedRemedy")}</p>
            </div>
          ) : null}
          <div className="actions">
            {/* Destructive, like every irreversible action in the desktop app, and with a way out
                beside it: the form used to offer an ordinary blue button and nothing else. */}
            <button className="destructive" type="submit" disabled={busy || password === ""}>
              {busy ? t("account.deleting") : t("account.submit")}
            </button>
            <BusyStatus busy={busy} text={t("account.deleting")} />
            <button className="secondary" type="button" disabled={busy} onClick={() => navigate("/")}>
              {t("account.cancel")}
            </button>
          </div>
        </form>
      </section>
    </main>
  );
}

/** The route's two reasons by name; anything else is described without claiming which it is. */
function reasonKey(reason: string): "account.blockedSoleOwner" | "account.blockedInUse" | "account.blockedOther" {
  if (reason === "sole owner") return "account.blockedSoleOwner";
  if (reason === "in use") return "account.blockedInUse";
  return "account.blockedOther";
}

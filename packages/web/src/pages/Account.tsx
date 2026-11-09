import { useEffect, useState } from "react";
import {
  deleteAccount,
  confirmClerkDeletion,
  fetchAccountExport,
  getToken,
  saveBlob,
  setToken,
  tokenExpired,
  type BlockingWorkspace,
} from "../api.js";
import { ApiError } from "../api.js";
import { describeFailure } from "../api-errors.js";
import { useT } from "../i18n.js";
import { BusyStatus } from "./BusyStatus.js";
import type { AuthConfig } from "../auth-config.js";

/**
 * The signed-in account: download its data (#992 §5), or delete it (#747).
 *
 * Delete the signed-in account (#747): the web half of self-service deletion, beside the desktop
 * app's Settings › Account. Deletion needs a password or Clerk confirmation of this same account.
 */
export function Account({
  navigate,
  saveImpl = saveBlob,
  authConfig,
}: {
  navigate: (path: string) => void;
  /** Saving the file, injected for tests (jsdom has no download). */
  saveImpl?: typeof saveBlob;
  authConfig?: AuthConfig;
}): JSX.Element {
  const t = useT();
  const config = authConfig;
  const [exporting, setExporting] = useState(false);
  const [exportState, setExportState] = useState<"idle" | "done" | string>("idle");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(() => {
    const code = new URLSearchParams(window.location.search).get("authError");
    return code ? t(code === "clerk_account_mismatch" ? "clerk.accountMismatch" : "clerk.failed") : null;
  });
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

  async function downloadData(): Promise<void> {
    setExporting(true);
    setExportState("idle");
    try {
      const { filename, blob } = await fetchAccountExport();
      saveImpl(filename, blob);
      setExportState("done");
    } catch (err) {
      if (err instanceof ApiError && err.failure.status === 401) {
        setToken(null);
        navigate(`/login?next=${encodeURIComponent("/account")}`);
        return;
      }
      setExportState(describeFailure(t, err, { generic: "account.exportFailed" }));
    } finally {
      setExporting(false);
    }
  }

  async function confirmDeletion(): Promise<void> {
    setConfirming(true);
    setError(null);
    try {
      const { url } = await confirmClerkDeletion();
      window.location.assign(url);
    } catch (err) {
      if (err instanceof ApiError && err.failure.status === 401) {
        setToken(null);
        navigate(`/login?next=` + encodeURIComponent("/account"));
        return;
      }
      setError(describeFailure(t, err, { generic: "clerk.failed" }));
    } finally {
      setConfirming(false);
    }
  }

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
          setError(t(config?.localLoginEnabled === false ? "clerk.confirmationRequired" : "account.passwordRequired"));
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
        <h2>{t("account.exportTitle")}</h2>
        <p>{t("account.exportIntro")}</p>
        <div className="actions">
          <button type="button" disabled={exporting} onClick={() => void downloadData()}>
            {exporting ? t("account.exporting") : t("account.exportSubmit")}
          </button>
          <BusyStatus busy={exporting} text={t("account.exporting")} />
        </div>
        {exportState === "done" ? <p className="success" role="status">{t("account.exported")}</p> : null}
        {exportState !== "idle" && exportState !== "done" ? (
          <div className="error" role="alert">{exportState}</div>
        ) : null}
        <h2>{t("account.deleteTitle")}</h2>
        <p>{t("account.warning")}</p>
        <form onSubmit={submit}>
          {config?.clerkEnabled ? <p><button type="button" disabled={busy || confirming} onClick={() => void confirmDeletion()}>{t(confirming ? "clerk.confirming" : "clerk.confirmDeletion")}</button></p> : null}
          {config?.localLoginEnabled !== false ? (
          <label>
            {t("account.password")}
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required={!config?.clerkEnabled}
            />
          </label>
          ) : null}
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
            <button className="destructive" type="submit" disabled={busy || confirming || (!config?.clerkEnabled && password === "")}>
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

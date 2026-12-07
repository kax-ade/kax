import { useLayoutEffect, useRef, useState } from "react";
import { ApiError, consumeWorkspaceInvite, getToken, setToken, tokenExpired } from "../api.js";
import { describeFailure } from "../api-errors.js";
import { useT } from "../i18n.js";
import { consumePendingNext, rememberPendingNext } from "../next.js";
import { BusyStatus } from "./BusyStatus.js";

/**
 * Clickable HTTPS workspace invite landing page (`/join?code=...`) (#999 §2).
 *
 * # Unauthenticated preview policy
 *
 * Shows **nothing** about the workspace before authentication — no name, no inviter, no member
 * count — so an invite URL leaked into logs or a link unfurler cannot reveal private workspace
 * metadata. Visitors sign in or register first (with `code` preserved across login, registration,
 * and email verification), or hand off directly to the desktop app via `cadre://join`.
 */
export function Join({ code, navigate }: { code: string; navigate: (path: string) => void }): JSX.Element {
  const t = useT();
  const trimmed = code.trim();
  const [busy, setBusy] = useState(false);
  const [joined, setJoined] = useState<{ name: string; role: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const active = useRef(false);

  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const token = getToken();
  const signedIn = token !== null && !tokenExpired(token);
  const selfPath = trimmed ? `/join?code=${encodeURIComponent(trimmed)}` : "/join";
  const loginPath = `/login?next=${encodeURIComponent(selfPath)}`;
  const registerPath = `/register?next=${encodeURIComponent(selfPath)}`;
  const appLink = trimmed
    ? `cadre://join?${new URLSearchParams({ code: trimmed, relay: location.origin }).toString()}`
    : "";

  async function redeem(): Promise<void> {
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      const workspace = await consumeWorkspaceInvite(trimmed);
      consumePendingNext();
      if (active.current) setJoined({ name: workspace.name, role: workspace.role });
    } catch (err) {
      if (!active.current) return;
      if (err instanceof ApiError && err.failure.status === 401) {
        setToken(null);
        rememberPendingNext(selfPath);
        navigate(loginPath);
        return;
      }
      setError(describeFailure(t, err, { generic: "join.failed", badRequest: "join.invalidCode" }));
    } finally {
      if (active.current) setBusy(false);
    }
  }

  async function copyCode(): Promise<void> {
    if (!trimmed) return;
    setCopyError(null);
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      setCopied(false);
      setCopyError(t("join.copyFailed"));
      return;
    }
    try {
      await navigator.clipboard.writeText(trimmed);
      if (active.current) setCopied(true);
    } catch {
      if (active.current) {
        setCopied(false);
        setCopyError(t("join.copyFailed"));
      }
    }
  }

  if (!trimmed) {
    return (
      <main className="shell">
        <section className="panel">
          <h1>{t("join.title")}</h1>
          <p className="error" role="alert">{t("join.missingCode")}</p>
        </section>
      </main>
    );
  }

  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("join.title")}</h1>

        {joined ? (
          <>
            <p className="success" role="status">
              {t("join.joined", { name: joined.name, role: joined.role })}
            </p>
            <div className="actions">
              <a className="button" href={appLink}>{t("join.openApp")}</a>
            </div>
          </>
        ) : !signedIn ? (
          <>
            <p>{t("join.signInLede")}</p>
            <div className="actions">
              <button
                type="button"
                onClick={() => {
                  rememberPendingNext(selfPath);
                  navigate(loginPath);
                }}
              >
                {t("app.logIn")}
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  rememberPendingNext(selfPath);
                  navigate(registerPath);
                }}
              >
                {t("app.register")}
              </button>
            </div>
            <p className="hint">{t("join.appFallbackHint")}</p>
            <p className="code">{trimmed}</p>
            {copyError ? <p className="error" role="alert">{copyError}</p> : null}
            <div className="actions">
              <a className="button secondary" href={appLink}>{t("join.openApp")}</a>
              <button type="button" className="secondary" onClick={() => void copyCode()}>
                {copied ? t("join.copied") : t("join.copyCode")}
              </button>
            </div>
          </>
        ) : (
          <>
            <p>{t("join.readyLede")}</p>
            <p className="code">{trimmed}</p>
            <BusyStatus busy={busy} text={t("join.joining")} />
            {error ? <div className="error" role="alert">{error}</div> : null}
            {copyError ? <p className="error" role="alert">{copyError}</p> : null}
            <div className="actions">
              <button type="button" onClick={() => void redeem()} disabled={busy}>
                {busy ? t("join.joining") : t("join.submit")}
              </button>
              <a className="button secondary" href={appLink}>{t("join.openApp")}</a>
              <button type="button" className="secondary" onClick={() => void copyCode()}>
                {copied ? t("join.copied") : t("join.copyCode")}
              </button>
            </div>
          </>
        )}
      </section>
    </main>
  );
}

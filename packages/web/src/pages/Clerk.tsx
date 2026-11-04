import { useEffect, useRef, useState } from "react";
import { apiFetch, setToken } from "../api.js";
import { useAuthConfig } from "../auth-config.js";
import { useT } from "../i18n.js";
import { nextPath, safeNextPath } from "../next.js";
import { LegalLinks } from "./LegalLinks.js";
import type { ReactNode } from "react";

export function ClerkButton(): JSX.Element {
  const t = useT();
  return (
    <div className="actions">
      <a
        className="clerk-button"
        href={`/auth/clerk/start?next=` + encodeURIComponent(nextPath())}
      >
        {t("clerk.continue")}
      </a>
    </div>
  );
}

// No local form is mounted until the server has stated its login policy.
export function LoginPolicy({
  children,
  navigate,
}: {
  children: ReactNode;
  navigate: (path: string) => void;
}): JSX.Element {
  const t = useT();
  const config = useAuthConfig();
  if (config?.localLoginEnabled) return <>{children}</>;
  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("login.title")}</h1>
        {config === undefined ? (
          <p role="status">{t("clerk.loading")}</p>
        ) : config === null ? (
          <>
            <p className="error" role="alert">
              {t("clerk.unavailable")}
            </p>
            <button type="button" onClick={() => location.reload()}>
              {t("clerk.retry")}
            </button>
          </>
        ) : config?.clerkEnabled ? (
          <>
            <ClerkError />
            <ClerkButton />
          </>
        ) : (
          <p role="alert">{t("clerk.unavailable")}</p>
        )}
        <LegalLinks navigate={navigate} variant="footer" />
      </section>
    </main>
  );
}

export function ClerkError(): JSX.Element | null {
  const t = useT();
  const error = new URLSearchParams(location.search).get("authError");
  if (!error) return null;
  const message =
    error === "clerk_conflict"
      ? t("clerk.conflict")
      : error === "clerk_suspended"
        ? t("error.accountSuspended")
        : error === "clerk_unavailable"
          ? t("clerk.unavailable")
          : t("clerk.failed");
  return (
    <p className="error" role="alert">
      {message}
    </p>
  );
}

export function ClerkReturn({
  navigate,
}: {
  navigate: (path: string) => void;
}): JSX.Element {
  const t = useT();
  const [failed, setFailed] = useState(false);
  // StrictMode's effect replay must not consume the one-shot handoff twice.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      try {
        const response = await apiFetch("/auth/clerk/session", {
          method: "POST",
          credentials: "same-origin",
        });
        if (!response.ok) throw new Error("handoff refused");
        const body: unknown = await response.json();
        if (
          !body ||
          typeof body !== "object" ||
          !("token" in body) ||
          typeof body.token !== "string" ||
          !body.token
        )
          throw new Error("missing token");
        const next = safeNextPath(
          "next" in body && typeof body.next === "string" ? body.next : "/",
        );
        setToken(body.token);
        navigate(next);
      } catch {
        setFailed(true);
      }
    })();
  }, [navigate]);
  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("login.title")}</h1>
        <p role={failed ? "alert" : "status"}>
          {t(failed ? "clerk.failed" : "clerk.loading")}
        </p>
        {failed ? <a href="/login">{t("clerk.retry")}</a> : null}
      </section>
    </main>
  );
}

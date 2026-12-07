import { useEffect, useRef, useState } from "react";
import { verifyEmail } from "../api.js";
import { describeFailure } from "../api-errors.js";
import { useT } from "../i18n.js";
import { nextPath, peekPendingNext } from "../next.js";

type VerifyOutcome =
  | { kind: "verifying" }
  | { kind: "missingToken" }
  | { kind: "verified" }
  | { kind: "failed"; message: string };

export function Verify({ token, navigate }: { token: string; navigate: (path: string) => void }): JSX.Element {
  const t = useT();
  const [outcome, setOutcome] = useState<VerifyOutcome>(() =>
    token ? { kind: "verifying" } : { kind: "missingToken" },
  );
  const redemption = useRef<ReturnType<typeof verifyEmail>>();

  useEffect(() => {
    if (!token) return;
    // App keys this page by token. Effect replay can subscribe again to the same redemption.
    const request = redemption.current ??= verifyEmail(token);
    let active = true;
    void request.then(
      () => {
        if (active) setOutcome({ kind: "verified" });
      },
      (err: unknown) => {
        if (active) {
          setOutcome({
            kind: "failed",
            message: describeFailure(t, err, { generic: "verify.failed", badRequest: "verify.invalidToken" }),
          });
        }
      },
    );
    return () => { active = false; };
  }, [t, token]);

  const goToLogin = () => {
    const queryNext = nextPath();
    const target = queryNext !== "/" ? queryNext : peekPendingNext();
    navigate(target !== "/" ? `/login?next=${encodeURIComponent(target)}` : "/login");
  };

  const isError = outcome.kind === "failed" || outcome.kind === "missingToken";
  const statusClass =
    outcome.kind === "verified" ? "success" : isError ? "error" : "hint";
  const message =
    outcome.kind === "verifying"
      ? t("verify.verifying")
      : outcome.kind === "missingToken"
        ? t("verify.missingToken")
        : outcome.kind === "verified"
          ? t("verify.verified")
          : outcome.message;

  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("verify.title")}</h1>
        <p
          className={statusClass}
          role={isError ? "alert" : "status"}
          aria-live={isError ? undefined : "polite"}
        >
          {message}
        </p>
        {outcome.kind === "verifying" ? null : (
          <div className="actions">
            <button type="button" onClick={goToLogin}>
              {t("verify.logIn")}
            </button>
            {isError ? (
              <button
                type="button"
                className="secondary"
                onClick={() => navigate("/register")}
              >
                {t("verify.register")}
              </button>
            ) : null}
          </div>
        )}
      </section>
    </main>
  );
}

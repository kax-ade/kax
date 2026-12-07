import { useEffect, useRef, useState } from "react";
import { verifyEmail } from "../api.js";
import { describeFailure } from "../api-errors.js";
import { useT } from "../i18n.js";
import { nextPath, peekPendingNext } from "../next.js";

export function Verify({ token, navigate }: { token: string; navigate: (path: string) => void }): JSX.Element {
  const t = useT();
  /*
   * The resolved *text* is held in state, not a key, so it will not re-render into another
   * language. That is fine here and nowhere else in the app: this page resolves its locale once at
   * init from `navigator.language` and offers no switcher, so the language cannot change under it.
   * Storing a key and translating at render would be the right shape if that ever stops being true.
   */
  const [status, setStatus] = useState(() => t(token ? "verify.verifying" : "verify.missingToken"));
  const redemption = useRef<ReturnType<typeof verifyEmail>>();

  useEffect(() => {
    if (!token) return;
    // App keys this page by token. Effect replay can subscribe again to the same redemption.
    const request = redemption.current ??= verifyEmail(token);
    let active = true;
    void request.then(
      () => {
        if (active) setStatus(t("verify.verified"));
      },
      (err: unknown) => {
        if (active) setStatus(describeFailure(t, err, { generic: "verify.failed", badRequest: "verify.invalidToken" }));
      },
    );
    return () => { active = false; };
  }, [t, token]);

  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("verify.title")}</h1>
        {/* Polite and always mounted: the text changes from "Verifying..." to the outcome after a
            round trip, with focus nowhere near it. */}
        <p role="status" aria-live="polite">{status}</p>
        <div className="actions">
          <button
            type="button"
            onClick={() => {
              const queryNext = nextPath();
              const target = queryNext !== "/" ? queryNext : peekPendingNext();
              navigate(target !== "/" ? `/login?next=${encodeURIComponent(target)}` : "/login");
            }}
          >
            {t("verify.logIn")}
          </button>
        </div>
      </section>
    </main>
  );
}

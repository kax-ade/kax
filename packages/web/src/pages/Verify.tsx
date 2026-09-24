import { useEffect, useState } from "react";
import { verifyEmail } from "../api.js";
import { describeFailure } from "../api-errors.js";
import { useT } from "../i18n.js";

export function Verify({ navigate }: { navigate: (path: string) => void }): JSX.Element {
  const t = useT();
  /*
   * The resolved *text* is held in state, not a key, so it will not re-render into another
   * language. That is fine here and nowhere else in the app: this page resolves its locale once at
   * init from `navigator.language` and offers no switcher, so the language cannot change under it.
   * Storing a key and translating at render would be the right shape if that ever stops being true.
   */
  const [status, setStatus] = useState(() => t("verify.verifying"));

  useEffect(() => {
    const token = new URLSearchParams(location.search).get("token");
    if (!token) {
      setStatus(t("verify.missingToken"));
      return;
    }

    verifyEmail(token)
      .then(() => setStatus(t("verify.verified")))
      // `invalid or expired token` is a 400, and it is the answer to a used link as well as a
      // stale one -- the sentence has to cover both without claiming to know which.
      .catch((err: unknown) =>
        setStatus(describeFailure(t, err, { generic: "verify.failed", badRequest: "verify.invalidToken" })),
      );
  }, [t]);

  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("verify.title")}</h1>
        {/* Polite and always mounted: the text changes from "Verifying..." to the outcome after a
            round trip, with focus nowhere near it. */}
        <p role="status" aria-live="polite">{status}</p>
        <div className="actions">
          <button type="button" onClick={() => navigate("/login")}>{t("verify.logIn")}</button>
        </div>
      </section>
    </main>
  );
}

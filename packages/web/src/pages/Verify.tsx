import { useEffect, useState } from "react";
import { verifyEmail } from "../api.js";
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
      // The relay's own message is passed through untranslated; see Login.tsx.
      .catch((err) => setStatus(err instanceof Error ? err.message : t("verify.failed")));
  }, [t]);

  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("verify.title")}</h1>
        <p>{status}</p>
        <div className="actions">
          <button type="button" onClick={() => navigate("/login")}>{t("verify.logIn")}</button>
        </div>
      </section>
    </main>
  );
}

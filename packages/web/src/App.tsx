import { Suspense, lazy, useEffect, useState } from "react";
import { useT } from "./i18n.js";
import { Account } from "./pages/Account.js";
import { Device } from "./pages/Device.js";
import { LegalLinks } from "./pages/LegalLinks.js";
import { Login } from "./pages/Login.js";
import { Register } from "./pages/Register.js";
import { Verify } from "./pages/Verify.js";

const NAVIGATE_EVENT = "cadre:navigate";

/* Lazy: the markdown renderer and both documents are a third of the bundle, and only these two
   routes need them. A chunk that fails to load -- a tab left open across a deploy that renamed it,
   most often -- renders a sentence and a way on, not a blank page: there is no error boundary here,
   so a rejected import would otherwise unmount the whole app. */
const Legal = lazy(() => import("./pages/Legal.js").catch(() => ({ default: LegalUnavailable })));

function LegalUnavailable(): JSX.Element {
  const t = useT();
  return (
    <main className="shell">
      <section className="panel">
        <p className="error" role="alert">{t("legal.unavailable")}</p>
        <div className="actions">
          <button type="button" onClick={() => location.reload()}>{t("legal.reload")}</button>
        </div>
      </section>
    </main>
  );
}

function LegalLoading(): JSX.Element {
  const t = useT();
  return (
    <main className="shell">
      <section className="panel">
        <p role="status">{t("legal.loading")}</p>
      </section>
    </main>
  );
}

export function navigate(path: string): void {
  history.pushState(null, "", path);
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
}

function usePathname(): string {
  const [pathname, setPathname] = useState(() => location.pathname);

  useEffect(() => {
    const update = () => setPathname(location.pathname);
    window.addEventListener("popstate", update);
    window.addEventListener(NAVIGATE_EVENT, update);
    return () => {
      window.removeEventListener("popstate", update);
      window.removeEventListener(NAVIGATE_EVENT, update);
    };
  }, []);

  return pathname;
}

function Welcome(): JSX.Element {
  const t = useT();
  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("app.title")}</h1>
        <p>{t("app.tagline")}</p>
        <div className="actions">
          <button type="button" onClick={() => navigate("/login")}>{t("app.logIn")}</button>
          <button type="button" onClick={() => navigate("/register")}>{t("app.register")}</button>
        </div>
        {/* Always offered: the page itself sends a visitor who is not signed in to log in first, and
            this page keeps only a five-minute access token, so "is there a token here" says nothing
            about whether the visitor has an account. */}
        <p>
          <a href="/account" onClick={(event) => { event.preventDefault(); navigate("/account"); }}>
            {t("app.deleteAccount")}
          </a>
        </p>
        <LegalLinks navigate={navigate} variant="footer" />
      </section>
    </main>
  );
}

export function App(): JSX.Element {
  const pathname = usePathname();
  let page: JSX.Element;

  switch (pathname) {
    case "/login":
      page = <Login navigate={navigate} />;
      break;
    case "/register":
      page = <Register navigate={navigate} />;
      break;
    case "/verify":
      page = <Verify navigate={navigate} />;
      break;
    case "/device":
      page = <Device navigate={navigate} />;
      break;
    case "/account":
      page = <Account navigate={navigate} />;
      break;
    case "/privacy":
      page = <Suspense fallback={<LegalLoading />}><Legal doc="privacy" navigate={navigate} /></Suspense>;
      break;
    case "/terms":
      page = <Suspense fallback={<LegalLoading />}><Legal doc="terms" navigate={navigate} /></Suspense>;
      break;
    default:
      page = <Welcome />;
  }

  return (
    <>
      <style>{`
        :root { color: #17202a; background: #f5f7fb; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
        body { margin: 0; }
        button, input { font: inherit; }
        .shell { min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box; }
        .panel { width: min(420px, 100%); background: #fff; border: 1px solid #d7dee8; border-radius: 8px; padding: 24px; box-shadow: 0 16px 44px rgba(19, 33, 68, 0.12); box-sizing: border-box; }
        h1 { margin: 0 0 8px; font-size: 28px; line-height: 1.2; }
        p { color: #526070; line-height: 1.5; }
        form { display: grid; gap: 14px; margin-top: 18px; }
        label { display: grid; gap: 6px; color: #344052; font-size: 14px; }
        input { width: 100%; border: 1px solid #b9c3d2; border-radius: 6px; padding: 10px 12px; box-sizing: border-box; }
        button { border: 0; border-radius: 6px; background: #1769aa; color: #fff; padding: 10px 14px; cursor: pointer; }
        button.secondary { background: #e8edf4; color: #17202a; }
        button:disabled { cursor: default; opacity: 0.65; }
        .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 18px; }
        .error { color: #a52822; }
        .hint { color: #526070; font-size: 13px; margin: 0; }
        /* Empty live regions collapse without leaving the accessibility tree. \`display: none\` would
           drop them from it, and a region that re-enters the tree together with its text is commonly
           not announced -- the failure the always-mounted regions in Register.tsx exist to avoid. */
        .hint:empty, .error:empty, .success:empty { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); margin: 0; }
        .success { color: #1f7a4d; }
        /* The two documents are long prose: wider than a form, and left-aligned headings. */
        .panel.legal { width: min(760px, 100%); }
        .legal h1 { font-size: 26px; }
        .legal h2 { margin: 24px 0 8px; font-size: 19px; }
        .legal h3 { margin: 18px 0 6px; font-size: 16px; }
        .legal li { color: #526070; line-height: 1.5; margin: 4px 0; }
        .legal table { border-collapse: collapse; width: 100%; font-size: 14px; }
        .legal th, .legal td { border: 1px solid #d7dee8; padding: 6px 8px; text-align: left; vertical-align: top; color: #344052; }
        .legal blockquote { margin: 0; padding: 8px 14px; border-left: 4px solid #d99a1e; background: #fdf6e7; }
        .legal code { font-size: 13px; }
        a { color: #1769aa; }
        .legal-links { margin-top: 16px; }
        .code { font-size: 28px; letter-spacing: 0.08em; font-weight: 700; color: #17202a; }
      `}</style>
      {page}
    </>
  );
}

import { Suspense, lazy, useSyncExternalStore } from "react";
import { useT } from "./i18n.js";
import { Account } from "./pages/Account.js";
import { Device } from "./pages/Device.js";
import { Join } from "./pages/Join.js";
import { LegalLinks } from "./pages/LegalLinks.js";
import { Login } from "./pages/Login.js";
import { Reclaim } from "./pages/Reclaim.js";
import { Register } from "./pages/Register.js";
import { Verify } from "./pages/Verify.js";
import { STYLES } from "./styles.js";
import { ClerkReturn, LoginPolicy } from "./pages/Clerk.js";
import { useAuthConfig } from "./auth-config.js";

const NAVIGATE_EVENT = "cadre:navigate";

/* Lazy: the markdown renderer and the documents are a third of the bundle, and only these three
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
        <p role="status" className="hint">{t("legal.loading")}</p>
      </section>
    </main>
  );
}

export function navigate(path: string): void {
  history.pushState(null, "", path);
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
}

function subscribePath(update: () => void): () => void {
 window.addEventListener("popstate", update);
 window.addEventListener(NAVIGATE_EVENT, update);
 return () => { window.removeEventListener("popstate", update); window.removeEventListener(NAVIGATE_EVENT, update); };
}

function useLocation(): URL {
 // Re-check after subscribing: /device can navigate from its mount effect,
 // before the router's subscription exists on a direct browser entry.
 return new URL(useSyncExternalStore(subscribePath, () => location.href));
}

function Welcome(): JSX.Element {
  const t = useT();
  const config = useAuthConfig();
  return (
    <main className="shell">
      <section className="panel">
        <h1>{t("app.title")}</h1>
        <p>{t("app.tagline")}</p>
        <div className="actions">
          <button type="button" onClick={() => navigate("/login")}>{t("app.logIn")}</button>
          {config?.localLoginEnabled ? <button type="button" onClick={() => navigate("/register")}>{t("app.register")}</button> : null}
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

function AccountPage(): JSX.Element {
 const config = useAuthConfig();
 return <Account navigate={navigate} authConfig={config ?? undefined} />;
}

export function App(): JSX.Element {
  const { pathname, searchParams } = useLocation();
  let page: JSX.Element;

  switch (pathname) {
    case "/login":
      page = <LoginPolicy navigate={navigate}><Login navigate={navigate} /></LoginPolicy>;
      break;
    case "/login/clerk":
      page = <ClerkReturn navigate={navigate} />;
      break;
    case "/register":
      page = <LoginPolicy navigate={navigate}><Register navigate={navigate} /></LoginPolicy>;
      break;
    case "/verify": {
      const token = searchParams.get("token") ?? "";
      page = <LoginPolicy navigate={navigate}><Verify key={token} token={token} navigate={navigate} /></LoginPolicy>;
      break;
    }
    case "/reclaim":
      page = <LoginPolicy navigate={navigate}><Reclaim navigate={navigate} /></LoginPolicy>;
      break;
    case "/device": {
      const userCode = searchParams.get("user_code") ?? "";
      page = <Device key={userCode} userCode={userCode} navigate={navigate} />;
      break;
    }
    case "/join": {
      const code = searchParams.get("code") ?? "";
      page = <Join key={code} code={code} navigate={navigate} />;
      break;
    }
    case "/account":
      page = <AccountPage />;
      break;
    case "/privacy":
      page = <Suspense fallback={<LegalLoading />}><Legal doc="privacy" navigate={navigate} /></Suspense>;
      break;
    case "/terms":
      page = <Suspense fallback={<LegalLoading />}><Legal doc="terms" navigate={navigate} /></Suspense>;
      break;
    case "/known-issues":
      page = <Suspense fallback={<LegalLoading />}><Legal doc="knownIssues" navigate={navigate} /></Suspense>;
      break;
    default:
      page = <Welcome />;
  }

  return (
    <>
      <style>{STYLES}</style>
      {page}
    </>
  );
}

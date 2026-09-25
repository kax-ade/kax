import { useEffect, type MouseEvent, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import privacyNotice from "../../../../docs/legal/privacy-notice.md?raw";
import betaTerms from "../../../../docs/legal/beta-terms.md?raw";
import { useT } from "../i18n.js";
import { LEGAL_PATHS, type LegalDocument } from "./LegalLinks.js";

/**
 * The privacy notice and the beta terms (#753), at `/privacy` and `/terms`.
 *
 * **The markdown in `docs/legal/` is the only copy.** It is imported as text at build time rather
 * than restated here, so the page a person agrees to and the file a reviewer reads on GitHub cannot
 * drift apart: a change to either document is a change to this bundle.
 *
 * Rendered by react-markdown, which builds React elements and never injects raw HTML -- the files are
 * ours, but nothing about rendering them needs `dangerouslySetInnerHTML`.
 *
 * English only, in both locales: these are the texts that apply, and an unreviewed translation of a
 * legal text is a second text that might say something different. The page chrome around them is
 * translated as usual.
 */

const SOURCES: Record<LegalDocument, string> = { privacy: privacyNotice, terms: betaTerms };

/**
 * The documents link to each other by file name, so the links also work where the files are read on
 * GitHub. Served here, a file name is mapped onto its route; anything else is left alone.
 */
const DOC_ROUTES: Record<string, string> = {
  "./privacy-notice.md": LEGAL_PATHS.privacy,
  "privacy-notice.md": LEGAL_PATHS.privacy,
  "./beta-terms.md": LEGAL_PATHS.terms,
  "beta-terms.md": LEGAL_PATHS.terms,
};

export default function Legal({
  doc,
  navigate,
}: {
  doc: LegalDocument;
  navigate: (path: string) => void;
}): JSX.Element {
  const t = useT();
  useEffect(() => {
    const previous = document.title;
    document.title = `${t(doc === "privacy" ? "legal.privacy" : "legal.terms")} - CADRE`;
    return () => {
      document.title = previous;
    };
  }, [doc, t]);
  return (
    <main className="shell">
      <article className="panel legal">
        {/* The documents exist in English only; say so, or a zh-CN page labels them Chinese. The
            button below is translated, so it stays outside. */}
        <div lang="en">
        <Markdown
          remarkPlugins={[remarkGfm]}
          components={{
            a: ({ href, children }) => <DocLink href={href} navigate={navigate}>{children}</DocLink>,
          }}
        >
          {SOURCES[doc]}
        </Markdown>
        </div>
        <div className="actions">
          <button className="secondary" type="button" onClick={() => navigate("/")}>
            {t("legal.home")}
          </button>
        </div>
      </article>
    </main>
  );
}

function DocLink({
  href,
  navigate,
  children,
}: {
  href: string | undefined;
  navigate: (path: string) => void;
  children: ReactNode;
}): JSX.Element {
  const route = href === undefined ? undefined : DOC_ROUTES[href];
  if (route !== undefined) {
    return (
      <a
        href={route}
        onClick={(event: MouseEvent<HTMLAnchorElement>) => {
          event.preventDefault();
          navigate(route);
        }}
      >
        {children}
      </a>
    );
  }
  // An anchor within this document stays in the page.
  if (href?.startsWith("#")) return <a href={href}>{children}</a>;
  // Off-site (GitHub, a vendor's terms): a new tab, so the reader does not lose their place here.
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

import { useEffect, type MouseEvent, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import privacyNotice from "../../../../docs/legal/privacy-notice.md?raw";
import betaTerms from "../../../../docs/legal/beta-terms.md?raw";
import knownIssues from "../../../../docs/alpha/known-issues.md?raw";
import { useT } from "../i18n.js";
import { KNOWN_ISSUES_PATH, LEGAL_PATHS, type ServedDocument } from "./LegalLinks.js";

/**
 * The privacy notice and the beta terms (#753), at `/privacy` and `/terms`, and the alpha's
 * known-issues page (#756) at `/known-issues`.
 *
 * **The markdown in `docs/` is the only copy.** It is imported as text at build time rather than
 * restated here, so the page a person reads and the file a reviewer reads on GitHub cannot drift
 * apart: a change to any document is a change to this bundle.
 *
 * Rendered by react-markdown, which builds React elements and never injects raw HTML -- the files are
 * ours, but nothing about rendering them needs `dangerouslySetInnerHTML`.
 *
 * English only, in both locales: these are the texts that apply, and an unreviewed translation of a
 * legal text is a second text that might say something different. The known-issues page changes
 * weekly, and a translation would lag it. The page chrome around them is translated as usual.
 */

const SOURCES: Record<ServedDocument, string> = { privacy: privacyNotice, terms: betaTerms, knownIssues };

const TITLES = { privacy: "legal.privacy", terms: "legal.terms", knownIssues: "legal.knownIssues" } as const;

/** Where each document sits in the repository, which is what its relative links are relative to. */
const REPOSITORY = "https://github.com/DASHUIBOJI/gear-cadre/blob/main/";
const DIRECTORIES: Record<ServedDocument, string> = {
  privacy: "docs/legal/",
  terms: "docs/legal/",
  knownIssues: "docs/alpha/",
};

/**
 * The documents link to each other by relative file name, so the links also work where the files are
 * read on GitHub. Served here, a link is resolved against the document's place in the repository: a
 * document this page serves maps onto its route, and any other file becomes its GitHub URL, since as
 * a bare relative path it would land on this site's start page.
 */
const DOC_ROUTES: Record<string, string> = {
  [`${REPOSITORY}docs/legal/privacy-notice.md`]: LEGAL_PATHS.privacy,
  [`${REPOSITORY}docs/legal/beta-terms.md`]: LEGAL_PATHS.terms,
  [`${REPOSITORY}docs/alpha/known-issues.md`]: KNOWN_ISSUES_PATH,
};

export default function Legal({
  doc,
  navigate,
}: {
  doc: ServedDocument;
  navigate: (path: string) => void;
}): JSX.Element {
  const t = useT();
  useEffect(() => {
    const previous = document.title;
    document.title = `${t(TITLES[doc])} - CADRE`;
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
            a: ({ href, children }) => <DocLink href={href} doc={doc} navigate={navigate}>{children}</DocLink>,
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
  doc,
  navigate,
  children,
}: {
  href: string | undefined;
  doc: ServedDocument;
  navigate: (path: string) => void;
  children: ReactNode;
}): JSX.Element {
  // An anchor within this document stays in the page.
  if (href === undefined || href.startsWith("#")) return <a href={href}>{children}</a>;
  const resolved = resolve(href, doc);
  const route = resolved === null ? undefined : DOC_ROUTES[`${resolved.origin}${resolved.pathname}`];
  if (resolved !== null && route !== undefined) {
    const target = `${route}${resolved.hash}`;
    return (
      <a
        href={target}
        onClick={(event: MouseEvent<HTMLAnchorElement>) => {
          event.preventDefault();
          navigate(target);
        }}
      >
        {children}
      </a>
    );
  }
  // Off-site (GitHub, a vendor's terms): a new tab, so the reader does not lose their place here.
  return (
    <a href={resolved?.href ?? href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function resolve(href: string, doc: ServedDocument): URL | null {
  try {
    return new URL(href, `${REPOSITORY}${DIRECTORIES[doc]}`);
  } catch {
    return null;
  }
}

import { Trans } from "react-i18next";
import { isHostedRelay } from "../hosted.js";

/**
 * The two routes, and the links to them (#753). Kept apart from `Legal.tsx` so that the forms which
 * link the documents do not pull the markdown renderer and both texts into the sign-in bundle: the
 * document page is loaded lazily (see App.tsx), the links are not.
 */
export type LegalDocument = "privacy" | "terms";

export const LEGAL_PATHS: Record<LegalDocument, string> = { privacy: "/privacy", terms: "/terms" };

/**
 * The alpha's known-issues page (#756), rendered by the same page as the two legal texts. It is not
 * one of them, so the footer below does not link it; the desktop app's About box does.
 */
export const KNOWN_ISSUES_PATH = "/known-issues";

/** Every document `Legal.tsx` renders. */
export type ServedDocument = LegalDocument | "knownIssues";

/**
 * What someone is agreeing to, as two links. `consent` is the sentence under the register form;
 * `footer` is the bare pair, for the welcome page.
 */
export function LegalLinks({
  navigate,
  variant,
  hosted = isHostedRelay(),
}: {
  navigate: (path: string) => void;
  variant: "consent" | "footer";
  /** Whether this is the hosted relay's origin; see hosted.ts. Nothing renders when it is not. */
  hosted?: boolean;
}): JSX.Element | null {
  if (!hosted) return null;
  const link = (path: string) => (
    <a
      href={path}
      onClick={(event) => {
        event.preventDefault();
        navigate(path);
      }}
    />
  );
  if (variant === "consent") {
    // A new tab, not an in-app navigation: the consent line sits under a half-filled register form,
    // and navigating away would unmount it and throw away what the reader has typed.
    const tab = (path: string) => <a href={path} target="_blank" rel="noopener noreferrer" />;
    return (
      <p className="hint legal-links" data-testid="legal-consent">
        {/* One key through `Trans`: where the two links fall inside the sentence belongs to the language. */}
        <Trans i18nKey="legal.consent" components={{ terms: tab(LEGAL_PATHS.terms), privacy: tab(LEGAL_PATHS.privacy) }} />
      </p>
    );
  }
  return (
    <p className="hint legal-links">
      <Trans i18nKey="legal.footer" components={{ terms: link(LEGAL_PATHS.terms), privacy: link(LEGAL_PATHS.privacy) }} />
    </p>
  );
}

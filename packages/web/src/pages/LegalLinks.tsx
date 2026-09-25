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
    return (
      <p className="hint legal-links" data-testid="legal-consent">
        {/* One key through `Trans`: where the two links fall inside the sentence belongs to the language. */}
        <Trans i18nKey="legal.consent" components={{ terms: link(LEGAL_PATHS.terms), privacy: link(LEGAL_PATHS.privacy) }} />
      </p>
    );
  }
  return (
    <p className="hint legal-links">
      <Trans i18nKey="legal.footer" components={{ terms: link(LEGAL_PATHS.terms), privacy: link(LEGAL_PATHS.privacy) }} />
    </p>
  );
}

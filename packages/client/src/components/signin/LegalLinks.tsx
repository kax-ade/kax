import { useState, type ReactElement } from "react";
import { Trans } from "react-i18next";
import { usePlatform } from "../../platform/context.js";
import type { LegalUrls } from "../../platform/legalUrls.js";
import { useT } from "../../i18n/index.js";
import { FOCUS_RING } from "../ui/focus.js";

/**
 * The hosted relay's beta terms and privacy notice (#753), as links that open the user's browser.
 *
 * `consent` is the sentence under the create-account form; `footer` is the bare pair, for the
 * sign-in tab; `hosted` names the relay they belong to, for the About box, which is read by people
 * on every relay and must not imply the documents cover theirs. Callers pass `null` for a relay the documents do not describe
 * (see `legalUrlsFor`), and nothing renders.
 *
 * `openExternal` rejects when the browser hop fails, which in a packaged window is otherwise silent
 * (#47). The URL is then printed where the links were, so the reader can still get to the text.
 */
export function LegalLinks({
  urls,
  variant,
}: {
  urls: LegalUrls | null;
  variant: "consent" | "footer" | "hosted";
}): ReactElement | null {
  const t = useT();
  const platform = usePlatform();
  const [failed, setFailed] = useState<string | null>(null);
  if (urls === null) return null;

  const link = (url: string) => (
    <a
      href={url}
      rel="noreferrer noopener"
      draggable={false}
      className={`rounded-sm underline underline-offset-2 hover:text-foreground ${FOCUS_RING}`}
      onClick={(event) => {
        event.preventDefault();
        setFailed(null);
        void Promise.resolve(platform.openExternal(url)).catch(() => setFailed(url));
      }}
      onAuxClick={(event) => {
        event.preventDefault();
        setFailed(null);
        void Promise.resolve(platform.openExternal(url)).catch(() => setFailed(url));
      }}
    />
  );
  const components = { terms: link(urls.terms), privacy: link(urls.privacy) };

  return (
    <div className="grid gap-1 text-xs text-muted-foreground" data-testid={`legal-${variant}`}>
      <p>
        {variant === "hosted" ? (
          <Trans
            i18nKey="signin.legal.hosted"
            values={{ host: new URL(urls.terms).host }}
            components={components}
          />
        ) : (
          <Trans
            i18nKey={variant === "consent" ? "signin.legal.consent" : "signin.legal.footer"}
            components={components}
          />
        )}
      </p>
      {failed !== null ? (
        <p role="alert" className="text-destructive">
          {t("signin.legal.openFailed", { url: failed })}
        </p>
      ) : null}
    </div>
  );
}

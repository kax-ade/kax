import { OFFICIAL_RELAY_URL } from "./officialRelay.js";

/**
 * Where the hosted relay's privacy notice and beta terms live (#753).
 *
 * They are served by the relay's own gateway (`packages/web`, routes `/privacy` and `/terms`,
 * rendered from `docs/legal/`), so they are paths on the official relay's origin rather than a
 * second URL to keep in step with it.
 *
 * **Only the official relay has them.** The texts describe the service the CADRE maintainers run;
 * a relay somebody else runs is theirs to describe, and naming our documents under their form would
 * tell the user the wrong party holds their data. So a custom relay gets `null` and no links, even
 * when its gateway happens to serve the same bundle.
 */
export type LegalUrls = { privacy: string; terms: string };

function originOf(url: string): string | null {
  try {
    return new URL(url.trim()).origin;
  } catch {
    return null;
  }
}

function officialOrigin(officialRelayUrl: string): string | null {
  const origin = officialRelayUrl.trim() === "" ? null : originOf(officialRelayUrl);
  return origin === "null" ? null : origin;
}

/** The documents for the official relay, or `null` in a build that carries none. */
export function officialLegalUrls(officialRelayUrl: string = OFFICIAL_RELAY_URL): LegalUrls | null {
  const origin = officialOrigin(officialRelayUrl);
  if (origin === null) return null;
  return { privacy: `${origin}/privacy`, terms: `${origin}/terms` };
}

/**
 * The alpha's known-issues page (#756), served by the official relay's gateway beside the legal
 * texts (`packages/web`, route `/known-issues`, rendered from `docs/alpha/known-issues.md`). It
 * describes this build rather than a relay, so there is no `legalUrlsFor` counterpart: it is offered
 * whichever relay the reader signed in to. A build that carries no official relay has nowhere to
 * point, and gets `null`.
 */
export function officialKnownIssuesUrl(officialRelayUrl: string = OFFICIAL_RELAY_URL): string | null {
  const origin = officialOrigin(officialRelayUrl);
  return origin === null ? null : `${origin}/known-issues`;
}

/** The documents that apply to an account on `relayUrl`: the official relay's, or none. */
export function legalUrlsFor(relayUrl: string, officialRelayUrl: string = OFFICIAL_RELAY_URL): LegalUrls | null {
  const official = officialLegalUrls(officialRelayUrl);
  if (official === null) return null;
  return originOf(relayUrl) === originOf(officialRelayUrl) ? official : null;
}

/**
 * Whether this page is the hosted relay's own, and so whether its beta terms and privacy notice
 * (#753) apply to an account made here.
 *
 * Every gateway serves this bundle, the maintainers' and every self-hosted one alike. The documents
 * describe the relay the maintainers run, so the register page offers them as consent only on that
 * relay's origin. The pages at `/privacy` and `/terms` still render anywhere -- the texts say which
 * service they cover -- but nothing links a stranger's sign-up to them.
 *
 * `CADRE_OFFICIAL_RELAY_URL` is a vite define (vite.config.ts, read from distribution.env); the
 * `typeof` guard is the repo's idiom for a define a test runner may not apply.
 */
declare const CADRE_OFFICIAL_RELAY_URL: string | undefined;

const OFFICIAL = typeof CADRE_OFFICIAL_RELAY_URL === "undefined" ? "" : CADRE_OFFICIAL_RELAY_URL;

function originOf(url: string): string | null {
  try {
    return new URL(url.trim()).origin;
  } catch {
    return null;
  }
}

export function isHostedRelay(
  origin: string = typeof location === "undefined" ? "" : location.origin,
  official: string = OFFICIAL,
): boolean {
  if (official.trim() === "") return false;
  const expected = originOf(official);
  return expected !== null && expected !== "null" && expected === originOf(origin);
}

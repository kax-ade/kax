/**
 * The relay offered as "use the official relay" on the first step of sign-in.
 *
 * Baked in at build time so a first-run user does not have to know a URL to get anywhere. It
 * is a `define` in vite.config.ts, sourced from `CADRE_OFFICIAL_RELAY_URL` in the build
 * environment.
 *
 * **Unset hides the option rather than showing a dead one.** A build with no official relay is
 * every developer build and every self-hosted fork; offering them a button that points at
 * nothing would make the most prominent choice on the screen the one that cannot work.
 *
 * The `declare const` + `typeof` guard is this repo's idiom for a vite define (see
 * platform/index.ts and platform/buildVersion.ts): it keeps the module working under vitest,
 * which does not apply the define.
 */

declare const CADRE_OFFICIAL_RELAY_URL: string | undefined;

export const OFFICIAL_RELAY_URL: string =
  typeof CADRE_OFFICIAL_RELAY_URL === "undefined" ? "" : CADRE_OFFICIAL_RELAY_URL;

export function hasOfficialRelay(): boolean {
  return OFFICIAL_RELAY_URL.trim() !== "";
}

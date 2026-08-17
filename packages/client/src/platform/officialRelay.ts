/**
 * The relay offered as "use the official relay" on the first step of sign-in.
 *
 * Baked in at build time so a first-run user does not have to know a URL to get anywhere. It
 * is a `define` in vite.config.ts, sourced from `CADRE_OFFICIAL_RELAY_URL` in the build
 * environment.
 *
 * **Unset hides the option rather than showing a dead one.** A build with no official relay is
 * every self-hosted fork, and every release until a distribution sets that variable; offering
 * them a button that points at nothing would make the most prominent choice on the screen the
 * one that cannot work.
 *
 * The one exception is the **dev server**, which falls back to its own origin,
 * `http://localhost:3000`. That is not a shortcut for "the relay": `server.proxy` in
 * vite.config.ts path-splits that origin to cadre-api and cadre-relay exactly as caddy does in a
 * real deployment, because the client drives one base URL across two binaries and neither of
 * them emits a CORS header. Naming a service port instead fails twice over -- 8790 has no
 * `/version`, and the cross-origin fetch is refused before it arrives.
 *
 * The fallback is scoped to `vite dev` in vite.config.ts and asserted per mode in
 * officialRelay.test.ts, because the two ways for it to go wrong (a dev server that stops
 * offering it, a release that starts) are both silent.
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

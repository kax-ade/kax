/**
 * The proof of work `cadre-api` demands on `POST /auth/register`, from the browser sign-in page.
 *
 * # Why this file exists at all (#745)
 *
 * A relay with `ALTCHA_HMAC_KEY` set -- which is the setting a public relay should run with --
 * answers `400 {"error": "altcha required"}` to a registration that carries no proof. The desktop
 * and CLI paths solved that, because they fetch a challenge and solve it before submitting; the
 * browser page did neither, so **turning on the relay's main anti-abuse control broke browser
 * sign-up entirely** and left the user staring at the relay's raw `"altcha required"` string.
 *
 * # What it reuses, and what it does not
 *
 * The search itself is `@cadre/crypto/altcha`, the same module the desktop dialog uses, so there is
 * one implementation of the wire format rather than two that agree until one is edited. The
 * *hook* is not shared: the desktop one lives in the client app and speaks its own i18n, its own
 * relay layer and its own dialog states, and importing it would put the desktop client in this
 * bundle. What is shared is the fifteen lines that actually do the work; the state machine around
 * it is small enough that a second one is cheaper than the coupling.
 *
 * # No worker, deliberately
 *
 * The desktop solver runs off the UI thread because a million digests would freeze a dialog the
 * user is still typing into. Here the proof is fetched when the page loads and solved while the
 * user is typing their email address, so the common case has the work done before the form is
 * filled. A worker would add a second build target to a two-file bundle for a search that is
 * finished before it is needed -- and if a slow machine has not finished, the submit button says
 * so rather than lying about being ready.
 */

import {
  expiryOf,
  solveChallenge,
  type AltchaChallenge,
  type SolveResult,
} from "@cadre/crypto/altcha";

export type AltchaState =
  /** The relay asked for no proof (`ALTCHA_HMAC_KEY` unset, so the challenge route is 501). */
  | { status: "disabled" }
  | { status: "loading" }
  | { status: "solving"; progress: number }
  /** `expiresAt` in ms, from the salt, or null when the salt carries none (then it never stales). */
  | { status: "ready"; payload: string; expiresAt: number | null }
  /** Solved, then past the expiry its own salt carries. Recoverable: refresh. */
  | { status: "stale" }
  | { status: "failed" };

/**
 * `GET /auth/altcha/challenge`, or `null` when this relay asks for no proof.
 *
 * **501 and 404 both mean "this deployment has no gate", not "failure"**, and that is the whole
 * reason the return type is nullable rather than throwing. A deployment with no `ALTCHA_HMAC_KEY`
 * registers the route with the same `notServedHere` handler as any path it does not serve, so the
 * two statuses are the same answer reached two ways: the endpoint was never mounted. Treating
 * either as an error would make the ordinary no-gate relay -- every development machine -- unable
 * to register.
 *
 * Anything else that is not 2xx *is* an error, and it is thrown rather than folded into `null`: a
 * challenge that could not be fetched on a relay that does gate registration is not a registration
 * that should proceed without one.
 */
export async function fetchAltchaChallenge(fetchImpl: typeof fetch = fetch): Promise<AltchaChallenge | null> {
  const response = await fetchImpl("/auth/altcha/challenge", {
    method: "GET",
    headers: { accept: "application/json" },
    // Same-origin, and the response is a single-use puzzle: a cached one would hand a second user
    // a solution that is already spent. The server sets `no-store` itself; this says the same
    // thing to any cache in between.
    cache: "no-store",
  });
  if (response.status === 501 || response.status === 404) return null;
  if (!response.ok) throw new Error(`challenge request failed: ${response.status}`);
  return (await response.json()) as AltchaChallenge;
}

/** The largest search attempted, ten times the relay's default. A liveness bound, not a security one. */
const MAX_SEARCH = 10_000_000;

/**
 * How long before its salt expires a proof stops counting as ready.
 *
 * A proof submitted with one second left arrives expired after a slow round trip, and the user is
 * told to try again for something they did not do. Thirty seconds is far more than a register
 * request takes and a small fraction of the relay's ten-minute TTL (`altchaTTL`).
 */
export const EXPIRY_MARGIN_MS = 30_000;

/**
 * Fetch and solve, with the expiry the salt carries applied. **Never rejects**: every way this can
 * go wrong is a state, so a caller cannot strand the page at "loading" by forgetting a `.catch`.
 *
 * No timeout of its own: the search is bounded by `maxnumber` (itself bounded here), which is the
 * relay's own definition of how much work a proof is. A second clock on top would have to guess at
 * how slow a machine is allowed to be, and its guess would be wrong in the direction that matters
 * -- refusing a proof that was about to be found.
 */
export async function solveForRegistration(
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
  /** Aborts the search -- a superseded or unmounted page must not keep hashing a million digests. */
  signal?: AbortSignal,
): Promise<AltchaState> {
  let challenge: AltchaChallenge | null;
  try {
    challenge = await fetchAltchaChallenge(fetchImpl);
  } catch {
    // A gating relay that could not be asked -- a 500, or no network. Not `disabled`: registering
    // without a proof would be refused a moment later with a sentence about the proof.
    return { status: "failed" };
  }
  if (challenge === null) return { status: "disabled" };

  if (!Number.isFinite(challenge.maxnumber) || challenge.maxnumber > MAX_SEARCH) {
    return { status: "failed" };
  }

  let result: SolveResult;
  try {
    result = await solveChallenge(challenge, { signal });
  } catch {
    // SubtleCrypto is unavailable or refused -- a non-secure context, a sandboxed frame. The caller
    // shows the same "could not complete the check" as a search that found nothing, because from
    // the user's side those are one situation: reload and try again.
    return { status: "failed" };
  }
  if (!result.ok) return { status: "failed" };

  const expiresAt = expiryOf(challenge);
  if (expiresAt !== null && expiresAt - EXPIRY_MARGIN_MS <= now()) return { status: "stale" };

  return { status: "ready", payload: result.payload, expiresAt };
}

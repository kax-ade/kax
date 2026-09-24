/**
 * Password sign-in and registration against a relay.
 *
 * These are the routes the desktop never called: sign-in was a device flow, so `/auth/login`
 * and `/auth/register` existed on the server with no client. See the spec's §5.
 *
 * The credential is an **email**, not a username -- `loginRequest{Email, Password}` in
 * services/api/internal/server/accounts_writes.go. Register additionally needs a display name
 * and a password of at least eight UTF-16 code units; login accepts any non-empty password,
 * deliberately, so that a password set under an older policy still works.
 *
 * Every function takes `fetchImpl` last, which is this package's convention and its test seam.
 */

import type { AltchaChallenge } from "@cadre/crypto/altcha";
import { relayFailure } from "./errors.js";

/** What `POST /auth/login` answers. */
export interface LoginResult {
  token: string;
  refreshToken: string;
  userId: string;
  displayName: string;
}

export interface RegisterInput {
  email: string;
  password: string;
  displayName: string;
  /** The base64 proof, when the relay asked for one. Omitted entirely when it did not. */
  altcha?: string;
}

export interface RegisterResult {
  userId: string;
  /**
   * True when the relay mailed a confirmation link. The account exists and **cannot log in**
   * until the link is clicked, so there is nothing to poll and nothing to advance to.
   */
  emailVerificationRequired: boolean;
}

/** A register failure whose remedy is "solve a fresh challenge", not "fix your details". */
export interface AltchaStaleError extends Error {
  altchaStale: true;
}

function altchaStale(message: string): AltchaStaleError {
  return Object.assign(new Error(message), { altchaStale: true as const });
}

async function errorOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: unknown };
  return typeof body.error === "string" ? body.error : "";
}

export async function login(
  relayUrl: string,
  email: string,
  password: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LoginResult> {
  const res = await fetchImpl(`${relayUrl}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
    // See the note on `register`. A redirect here re-sends the password to wherever it points.
    redirect: "error",
  });
  if (!res.ok) {
    // Two statuses get their own sentence because the remedies differ and the relay's own
    // wording ("unauthorized", "email not verified") is not something to show a person.
    if (res.status === 401) {
      throw new Error("That email or password was not recognised.");
    }
    if (res.status === 403) {
      throw new Error(
        "This account's email address has not been confirmed yet. Use the link the relay sent you, then sign in.",
      );
    }
    throw await relayFailure("Signing in", res);
  }
  return (await res.json()) as LoginResult;
}

export async function register(
  relayUrl: string,
  input: RegisterInput,
  fetchImpl: typeof fetch = fetch,
): Promise<RegisterResult> {
  const body: Record<string, string> = {
    email: input.email,
    password: input.password,
    displayName: input.displayName,
  };
  // Absent rather than empty. A relay with no key configured ignores the member either way,
  // but sending `""` would be claiming to offer a proof and offering nothing.
  if (input.altcha) body.altcha = input.altcha;

  const res = await fetchImpl(`${relayUrl}/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    /*
     * A redirect is refused rather than followed, and this is the other half of the origin
     * check in version.ts.
     *
     * `fetch` follows 307 and 308 by **re-sending the body**, so a relay that passes the
     * probe can still bounce `/auth/register` or `/auth/login` to another origin and be handed
     * the password. Vetting where `/version` landed does not constrain where these two land.
     * A real relay never redirects these routes, so refusing costs nothing.
     */
    redirect: "error",
  });
  if (!res.ok) {
    if (res.status === 409) {
      throw new Error("That email address is already registered. Sign in instead, or use another address.");
    }
    if (res.status === 400) {
      // The three proof-of-work refusals, which the relay spells exactly this way (see
      // accounts_writes.go's errRouteAltcha* sentinels). All three are recoverable by taking a
      // fresh challenge, and none of them is the user's fault, so they are flagged rather than
      // shown as a validation failure against the form.
      const detail = await errorOf(res);
      if (detail === "altcha expired" || detail === "altcha required" || detail === "altcha invalid") {
        throw altchaStale("The verification check went stale. Trying again…");
      }
    }
    throw await relayFailure("Creating the account", res);
  }
  return (await res.json()) as RegisterResult;
}

/**
 * Ask the relay for a proof-of-work challenge.
 *
 * **Null means this relay wants no proof**, which is not an error and must not be treated as
 * one: `ALTCHA_HMAC_KEY` is opt-in, so the challenge route answers 501 on every deployment that
 * has not set it -- including every dev stack. A caller that threw here would make local
 * registration impossible. A 404 is read the same way, for a relay predating the route.
 *
 * Anything else still throws. A 503 is not "no proof needed"; registering without one would
 * simply fail later and less clearly.
 */
export async function fetchAltchaChallenge(
  relayUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AltchaChallenge | null> {
  const res = await fetchImpl(`${relayUrl}/auth/altcha/challenge`, {
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (res.status === 501 || res.status === 404) return null;
  if (!res.ok) throw await relayFailure("Preparing the verification check", res);
  return (await res.json()) as AltchaChallenge;
}

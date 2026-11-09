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
import { t } from "../i18n/index.js";
import { reachable, relayFailure } from "./errors.js";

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
      // Two 403s with different remedies: an operator's suspension (#747) is not something the
      // person can fix by clicking a link, so it must not be reported as an unconfirmed address.
      // Read directly rather than through `clone`: every branch here throws its own sentence, so
      // nothing reads the body after this.
      const body = (await Promise.resolve()
        .then(() => res.json())
        .catch(() => ({}))) as { error?: unknown };
      if (body.error === "account suspended") {
        throw new Error("This account has been suspended by the relay's operator.");
      }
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

/** A workspace that blocks an account's deletion, as `DELETE /auth/account` names it. */
export interface BlockingWorkspace {
  id: string;
  name: string;
  /** `"sole owner"` (others use it and nobody else owns it) or `"in use"` (it holds someone else's machine or archive). */
  reason: string;
}

/**
 * What asking the relay to delete an account can come to. Every refusal the route makes is a named
 * outcome rather than a thrown error, because each one is something the person can act on -- and a
 * generic "request failed: 409" is exactly the dead end the route's own refusal body exists to avoid.
 */
export type DeleteAccountOutcome =
  | { kind: "deleted" }
  | { kind: "password-required" }
  | { kind: "password-incorrect" }
  | { kind: "workspace-in-use"; workspaces: BlockingWorkspace[] }
  | { kind: "administrator" }
  /** 401: this membership's token is no longer accepted -- it has to sign in again first. */
  | { kind: "signed-out" };

/**
 * `DELETE /auth/account`: delete the signed-in account and everything it owns on this relay.
 *
 * The password is required by the route -- a bearer token alone cannot destroy an account -- and a
 * wrong one is 403, not 401, so the token this client holds stays valid. Anything the route does not
 * name as a refusal is thrown through `relayFailure`, like every other call here.
 */
export async function deleteAccount(
  relayUrl: string,
  token: string,
  password: string,
  rawFetch: typeof fetch = fetch,
): Promise<DeleteAccountOutcome> {
  const fetchImpl = reachable(rawFetch);
  const res = await fetchImpl(`${relayUrl.replace(/\/+$/, "")}/auth/account`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ password }),
    // The body carries the password: a redirect would re-send it to wherever it points.
    redirect: "error",
  });
  if (res.ok) return { kind: "deleted" };
  if (res.status === 401) return { kind: "signed-out" };
  if (res.status === 403 || res.status === 409) {
    const body = (await res.clone().json().catch(() => ({}))) as {
      error?: unknown;
      workspaces?: unknown;
    };
    if (body.error === "password required") return { kind: "password-required" };
    if (body.error === "password incorrect") return { kind: "password-incorrect" };
    if (body.error === "workspace in use") {
      const workspaces = Array.isArray(body.workspaces)
        ? body.workspaces.filter(
            (w): w is BlockingWorkspace =>
              typeof w === "object" &&
              w !== null &&
              typeof (w as BlockingWorkspace).id === "string" &&
              typeof (w as BlockingWorkspace).name === "string",
          )
        : [];
      return { kind: "workspace-in-use", workspaces };
    }
    if (body.error === "administrator accounts are deleted by an operator") return { kind: "administrator" };
  }
  throw await relayFailure(t("connection.relayErrors.operation.deleteAccount"), res);
}

/** What `GET /auth/account/export` can come to. Anything else is thrown through `relayFailure`. */
export type AccountExportOutcome =
  | { kind: "exported"; filename: string; bytes: Uint8Array }
  /** 401: this membership's token is no longer accepted -- it has to sign in again first. */
  | { kind: "signed-out" };

/**
 * `GET /auth/account/export` (#992 §5): everything the relay stores about the signed-in account, as
 * one JSON document. The bytes come back unparsed -- the file the person saves is the relay's own,
 * byte for byte -- under the file name the relay suggests.
 */
export async function exportAccount(
  relayUrl: string,
  token: string,
  rawFetch: typeof fetch = fetch,
): Promise<AccountExportOutcome> {
  const fetchImpl = reachable(rawFetch);
  const res = await fetchImpl(`${relayUrl.replace(/\/+$/, "")}/auth/account/export`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 401) return { kind: "signed-out" };
  if (!res.ok) throw await relayFailure(t("connection.relayErrors.operation.exportAccount"), res);
  const named = /filename="([^"/\\:]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1];
  return {
    kind: "exported",
    filename: named ?? "cadre-account-export.json",
    bytes: new Uint8Array(await res.arrayBuffer()),
  };
}

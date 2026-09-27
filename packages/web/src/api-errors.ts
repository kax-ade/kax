/**
 * The error a page shows, from whatever the relay answered.
 *
 * # Why this is a module and not a `catch` block in each page
 *
 * All four pages that talk to `cadre-api` had the same two lines in their `catch`: pass
 * `err.message` straight through, or show a generic translated string. That is wrong in both
 * directions at once.
 *
 * ## The relay's English was reaching users
 *
 * `"altcha required"`, `"email already registered"`, `"unauthorized"`, `"invalid or expired token"`
 * are wire values: they are the contract a *client* branches on (see packages/client/src/
 * relay/accounts.ts, which does exactly that) and they are written by a service that cannot know
 * the viewer's language. Shown to a person they are not merely untranslated, they are unactionable
 * -- "altcha required" names a widget the user has never heard of and does not say what to do.
 * Some of them used to be reasonable to pass through (a relay 500's message, say), but the web
 * surface only ever talks to a relay whose strings are in this file's table, so the passthrough was
 * buying nothing and costing the one case that mattered most (#745).
 *
 * ## The generic fallback was wrong in the other direction
 *
 * The old code showed the relay's message when there was one and a fixed "login failed" when there
 * was not -- so a network failure, a JSON parse failure and a 500 all read as "check your
 * password". A 429 is the clearest case: its `error` member is the HTTP reason phrase ("Too Many
 * Requests"), and the one thing that makes the answer useful -- `Retry-After` -- was dropped.
 *
 * # What it covers, and what it deliberately does not
 *
 * The table is the set of refusals this surface can actually provoke, each mapped to a translated,
 * actionable sentence. Everything else -- an unexpected status, a body that is not JSON, a
 * transport failure -- falls to a per-page generic sentence, which is honest about being generic.
 * The 5xx case is included because it is worth saying "not you" rather than "wrong password".
 *
 * The *reading* of a response -- status, `error` member, `Retry-After` -- is `failureOf` in api.ts,
 * next to the requests; this file is only the part that turns one into words.
 */

import type { ParseKeys, TFunction } from "i18next";
import { ApiError, type ApiFailure } from "./api.js";

/** Any key the catalog declares. Typed so a misspelt fallback is a typecheck failure. */
export type MessageKey = ParseKeys;

/**
 * The three refusals `cadre-api` answers to a registration that needs a proof of work.
 *
 * A documented contract, not incidental prose: `accounts_writes.go`'s `write` switch puts the
 * sentinel's own text in the body *so that a client can branch on it*, and
 * packages/client/src/relay/accounts.ts matches the same three strings. Each maps to a sentence
 * that says what to do, because "altcha expired" names a mechanism the user has never heard of.
 *
 * `expired` covers a stale challenge *and* a replayed one, deliberately -- the server keeps those
 * indistinguishable so the route is not an oracle for whether a salt was spent -- and the remedy
 * for both is the same: take a fresh challenge, which the register page does on its own.
 */
const ALTCHA_KEYS: Record<string, MessageKey> = {
  "altcha required": "error.altchaRequired",
  "altcha invalid": "error.altchaInvalid",
  "altcha expired": "error.altchaExpired",
};

/** Whether the relay refused the proof of work, which the register page answers with a fresh one. */
export function isAltchaRefusal(failure: ApiFailure): boolean {
  return failure.status === 400 && failure.code in ALTCHA_KEYS;
}

/** The per-page sentences `describeFailure` falls back to, since only the page knows what it was doing. */
export type Fallbacks = {
  /** Anything unrecognised: "registration failed", "approval failed". */
  generic: MessageKey;
  /** A 400 that is not a proof refusal, which each route means differently. */
  badRequest?: MessageKey;
};

/**
 * The sentence to show for whatever a request threw.
 *
 * The only place a failure becomes words, so the relay's wire values cannot leak onto a page by a
 * `catch` that forgot to map them. See the module comment for the table's reasoning.
 */
export function describeFailure(t: TFunction, err: unknown, fallbacks: Fallbacks): string {
  if (!(err instanceof ApiError)) {
    // `fetch` rejects only when no response arrived at all -- offline, DNS, a refused connection,
    // CORS. Everything with a status is an `ApiError`, so this is honestly "could not reach".
    return t("error.offline");
  }
  const failure = err.failure;
  switch (failure.status) {
    case 400:
      // The three ALTCHA sentinels by name; any other 400 is `bad request` / `invalid request`,
      // which mean a malformed form on register and an unknown code on /device.
      if (failure.code in ALTCHA_KEYS) return t(ALTCHA_KEYS[failure.code]!);
      return t(fallbacks.badRequest ?? fallbacks.generic);
    case 401:
      return t("error.unauthorized");
    case 403:
      // Two 403s on login with different remedies: an operator's suspension (#747) is not fixed by
      // confirming an address.
      if (failure.code === "account suspended") return t("error.accountSuspended");
      return t("error.emailNotVerified");
    case 409:
      return t("error.emailTaken");
    case 429:
      // `Retry-After` is the only part of a 429 a person can act on, so it is in the sentence when
      // the relay sent one. `seconds`, not `count`: `count` is i18next's plural trigger and no
      // catalog here declares `_one`/`_other` variants.
      return failure.retryAfterSeconds !== null
        ? t("error.tooManyRequestsWait", { seconds: failure.retryAfterSeconds })
        : t("error.tooManyRequests");
    default:
      // "Not you": a 5xx is worth distinguishing from "check your password".
      if (failure.status >= 500) return t("error.server");
      return t(fallbacks.generic);
  }
}

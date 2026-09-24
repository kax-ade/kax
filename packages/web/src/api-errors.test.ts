import i18next, { type TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import { describeFailure } from "./api-errors.js";
import { ApiError, failureOf, type ApiFailure } from "./api.js";
// For its side effect: initialising i18next with both catalogs, as the pages' `useT` import does.
import "./i18n.js";

/**
 * The one place a failure becomes words.
 *
 * # What this file is for
 *
 * Two defects met in the old `catch` blocks. The relay's wire values reached users -- `"altcha
 * required"` was on screen for anyone who tried to register against a relay with a proof of work
 * (#745) -- and everything without a message of its own read as "check your password", so a 500, a
 * 429 and an offline browser were indistinguishable.
 *
 * The table below is exhaustive on purpose. Every status it does not name falls to the page's own
 * generic sentence, which is the point: an unmapped 404 on `/auth/login` is a deployment problem,
 * and "login failed" is the honest thing to say about it.
 */

/** The real catalog's `t`, which is what `useT` hands a page; the hook itself needs a component. */
function translator(): TFunction {
  return i18next.t.bind(i18next) as TFunction;
}

function refusal(status: number, code = "", retryAfterSeconds: number | null = null): ApiError {
  const failure: ApiFailure = { status, code, retryAfterSeconds };
  return new ApiError(failure);
}

describe("describeFailure", () => {
  const t = translator();

  it("maps the three proof-of-work sentinels by name", () => {
    // The documented contract: `accounts_writes.go` puts the sentinel in the body so a client can
    // branch on it, and each of these has to say something a person can act on.
    expect(describeFailure(t, refusal(400, "altcha required"), { generic: "register.failed" })).toBe(
      "This relay asks new accounts to complete a verification check. One is being prepared; try again in a moment.",
    );
    expect(describeFailure(t, refusal(400, "altcha invalid"), { generic: "register.failed" })).toBe(
      "The verification check was not accepted. A new one is being prepared; try again in a moment.",
    );
    expect(describeFailure(t, refusal(400, "altcha expired"), { generic: "register.failed" })).toBe(
      "The verification check expired. A new one is being prepared; try again in a moment.",
    );
  });

  it("maps the statuses every page shares", () => {
    expect(describeFailure(t, refusal(401, "unauthorized"), { generic: "login.failed" })).toBe(
      "That email and password do not match an account.",
    );
    expect(describeFailure(t, refusal(403, "email not verified"), { generic: "login.failed" })).toBe(
      "Check your email and confirm your address before logging in.",
    );
    expect(describeFailure(t, refusal(409, "email already registered"), { generic: "register.failed" })).toBe(
      "An account already exists for that email address. Log in instead.",
    );
    expect(describeFailure(t, refusal(500, "internal error"), { generic: "login.failed" })).toBe(
      "This relay is having trouble right now. Try again in a moment.",
    );
  });

  it("tells a suspended account it was suspended, not that its address is unconfirmed", () => {
    // The other 403 on login (#747): confirming an address does nothing for a suspended account.
    expect(describeFailure(t, refusal(403, "account suspended"), { generic: "login.failed" })).toBe(
      "This account has been suspended by the relay's operator.",
    );
  });

  it("does not tell a user their password is wrong when the server is broken", () => {
    // The defect the old fallback had. A 500, a 502 and a 503 are all "not you".
    for (const status of [500, 502, 503, 504]) {
      expect(describeFailure(t, refusal(status), { generic: "login.failed" })).toBe(
        "This relay is having trouble right now. Try again in a moment.",
      );
    }
  });

  it("puts Retry-After into the 429 sentence when the relay sent one", () => {
    expect(describeFailure(t, refusal(429, "Too Many Requests", 42), { generic: "login.failed" })).toBe(
      "Too many attempts. Try again in 42 seconds.",
    );
    // ...and says something still true when it did not.
    expect(describeFailure(t, refusal(429, "Too Many Requests"), { generic: "login.failed" })).toBe(
      "Too many attempts. Wait a moment and try again.",
    );
  });

  it("falls back per page, because 'login failed' is not 'registration failed'", () => {
    // 404 is not a status this surface maps -- `/auth/login` missing means a misdeployed gateway.
    expect(describeFailure(t, refusal(404), { generic: "login.failed" })).toBe("login failed");
    expect(describeFailure(t, refusal(404), { generic: "register.failed" })).toBe("registration failed");
  });

  it("uses the page's own sentence for a 400 that is not a proof refusal", () => {
    // `invalid request` means a malformed form on register and an unknown code on /device.
    expect(
      describeFailure(t, refusal(400, "invalid request"), { generic: "register.failed", badRequest: "register.invalid" }),
    ).toBe("Check the email address and display name, then try again.");
    expect(
      describeFailure(t, refusal(400, "invalid request"), { generic: "device.failed", badRequest: "device.invalidCode" }),
    ).toBe("That code is not valid any more. Start the sign-in again from your device for a new one.");
  });

  it("says the relay is unreachable when nothing was answered at all", () => {
    // `fetch` rejects only when no response arrived: offline, DNS, a refused connection, CORS.
    expect(describeFailure(t, new TypeError("Failed to fetch"), { generic: "login.failed" })).toBe(
      "Could not reach the relay. Check your connection and try again.",
    );
    expect(describeFailure(t, new Error("boom"), { generic: "device.failed" })).toBe(
      "Could not reach the relay. Check your connection and try again.",
    );
  });

  it("never returns a wire value, whatever it is handed", () => {
    // A blunt guard over the whole table: none of these may come back verbatim.
    const wireValues = [
      "altcha required",
      "altcha invalid",
      "altcha expired",
      "unauthorized",
      "email not verified",
      "email already registered",
      "invalid or expired token",
      "invalid request",
      "internal error",
      "Too Many Requests",
    ];
    for (const status of [400, 401, 403, 409, 429, 500, 502, 503, 504, 404, 422]) {
      for (const code of [...wireValues, ""]) {
        const sentence = describeFailure(t, refusal(status, code, 12), {
          generic: "login.failed",
          badRequest: "register.invalid",
        });
        expect(sentence.length, `${status} ${code}`).toBeGreaterThan(0);
        expect(sentence, `${status} ${code}`).not.toBe(code);
        // The wire values are all lower-case or ASCII phrases; the sentences are not any of them.
        expect(wireValues.includes(sentence), `${status} ${code}`).toBe(false);
      }
    }
  });
});

describe("failureOf", () => {
  it("reads the error member and Retry-After", async () => {
    const response = new Response(JSON.stringify({ error: "altcha expired" }), {
      status: 400,
      headers: { "content-type": "application/json", "Retry-After": "30" },
    });
    await expect(failureOf(response)).resolves.toEqual({ status: 400, code: "altcha expired", retryAfterSeconds: 30 });
  });

  it("survives a body that is not JSON, which is what a proxy answers with", async () => {
    const response = new Response("<html>502 Bad Gateway</html>", { status: 502 });
    await expect(failureOf(response)).resolves.toEqual({ status: 502, code: "", retryAfterSeconds: null });
  });

  it("ignores a Retry-After that is an HTTP date rather than seconds", async () => {
    // Legal, and not worth parsing: the sentence without a number is still true.
    const response = new Response("{}", {
      status: 429,
      headers: { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" },
    });
    await expect(failureOf(response)).resolves.toEqual({ status: 429, code: "", retryAfterSeconds: null });
  });

  it("reads a body that is JSON but has no string error member", async () => {
    const response = new Response(JSON.stringify({ statusCode: 400, error: 7 }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
    await expect(failureOf(response)).resolves.toEqual({ status: 400, code: "", retryAfterSeconds: null });
  });
});

describe("ApiError", () => {
  it("keeps the wire value for inspection, and says where it came from", () => {
    const error = refusal(409, "email already registered");
    expect(error.message).toBe("email already registered");
    expect(error.name).toBe("ApiError");
    expect(error.failure.status).toBe(409);
  });

  it("still has a message when the relay sent none", () => {
    expect(refusal(502).message).toBe("request failed: 502");
  });
});

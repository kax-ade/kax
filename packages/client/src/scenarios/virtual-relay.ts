/**
 * A relay that does not exist, answering the half of joining one that happens over HTTP.
 *
 * # Why the fetch and not the seam
 *
 * `SignInDialog` takes a `fetchImpl`, and the sign-in scenarios use it to render a step in
 * isolation. That seam cannot preview *joining*, because the dialog a user actually opens is
 * constructed by `ServerMenu` from the rail's corner, which passes no seam - and rightly so, since
 * production has nothing to inject. So the fake goes one level lower, at `window.fetch`, and what
 * gets previewed is the real corner opening the real dialog against a server that isn't there.
 *
 * Only **cross-origin http(s)** requests are answered. Everything the page itself loads - modules,
 * HMR, fonts, the worker that solves the proof of work - is same-origin and goes to the untouched
 * `fetch` beneath. A relay is always a different origin than the app, which is what makes that
 * line a safe one to cut along.
 *
 * The scheme half of that test is not belt and braces. A `data:` URL's origin is the string
 * `"null"`, so an origin test alone reads one as cross-origin and answers it 404 - and the
 * workbench registers its colour themes as `data:` URLs it then fetches, so the whole editor
 * silently falls back to the stock light palette while the app around it stays dark.
 *
 * # What is fake and what is not
 *
 * Only the answers. The client half runs exactly as it does in production: a fresh signing keypair
 * per enrolment, real Argon2 over the recovery code, a real detached signature over the challenge
 * nonce below. The recovery material it mints is genuine and seals a genuine user key - it is just
 * sealed against a server that will never be asked for it again.
 *
 * # Where it stops
 *
 * At the socket. A joined server is then *dialled* (`controller.switchContext` -> a relay
 * transport), and nothing here speaks that protocol; the scenario replaces `switchContext` the way
 * `workspace-rail` already does, and seeds the roster the connection would have delivered. So this
 * module covers precisely the REST calls between "Join a server..." and a membership in the store:
 *
 *   GET  /version                   is this a relay, and one this build can talk to
 *   GET  /auth/altcha/challenge     501 - "this relay asks for no proof", the dev-stack answer
 *   POST /auth/register             an account, with no email to confirm
 *   POST /auth/login                the bearer token, and who it belongs to
 *   POST /auth/challenge + /verify  the keypair proving itself (relayAuthenticate)
 *   POST /auth/devices              this device, registered
 *   GET  /auth/recovery/status      never provisioned, so a first join mints recovery material
 *   POST /auth/recovery/provision   accepted and forgotten
 *   PUT  /auth/recovery/root-wrap/* the root sealed to the password; accepted and forgotten
 *
 * Anything else answers 404 with a sentence saying so, rather than hanging or resolving to
 * something a caller would misread as success.
 */

/** 32 bytes of canonical base64, the only nonce a client signs (`relayChallengeNonce`, #995). */
const NONCE = "Y2FkcmUtdmlydHVhbC1yZWxheS1ub25jZS0zMmJ5dGU=";
const TOKEN = "virtual-relay-token";
const REFRESH_TOKEN = "virtual-relay-refresh-token";

interface RegisteredAccount {
  userId: string;
  displayName: string;
}

let installed = false;

declare global {
  interface Window {
    /** How many times `/auth/verify` was asked, for the e2e that proves a refusal is final. */
    __virtualRelayVerifyCalls?: number;
  }
}

/**
 * What `/auth/verify` refuses with, when a scenario poses a relay that no longer accepts the stored
 * key: the relay's own 403 `error` strings (#203 §F, #747). Undefined answers with a token.
 */
export type VerifyRefusal = "device revoked" | "account suspended";
let verifyRefusal: VerifyRefusal | undefined;

/**
 * Swap `window.fetch` for one that answers a relay. Idempotent, and a no-op outside a browser.
 *
 * The original is captured rather than restored: a scenario page renders one scenario and is then
 * navigated away from, so the swap lives exactly as long as the page does.
 */
export function installVirtualRelay(options: { refuseVerify?: VerifyRefusal } = {}): void {
  verifyRefusal = options.refuseVerify;
  if (installed || typeof window === "undefined") return;
  installed = true;

  const real = window.fetch.bind(window);
  const pageOrigin = window.location.origin;
  const accounts = new Map<string, RegisteredAccount>();
  let devices = 0;

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let url: URL;
    try {
      url = new URL(href, pageOrigin);
    } catch {
      return real(input, init);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return real(input, init);
    if (url.origin === pageOrigin) return real(input, init);

    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    return answer(`${method} ${url.pathname}`, readBody(init?.body), accounts, () => (devices += 1));
  };
}

function answer(
  route: string,
  body: Record<string, unknown>,
  accounts: Map<string, RegisteredAccount>,
  nextDevice: () => number,
): Response {
  switch (route) {
    case "GET /version":
      // `minClientVersion` deliberately below every build: a preview must never fail as
      // "this relay needs a newer app", which is the one probe refusal nobody can act on here.
      return json({ product: "cadre", apiVersion: "1.0.0", minClientVersion: "0.0.0" });

    // 501 is how a relay with no `ALTCHA_HMAC_KEY` answers, and `fetchAltchaChallenge` reads it as
    // "no proof wanted" rather than as an error - so the Create account button is live at once
    // instead of sitting behind a hash nobody is here to watch.
    case "GET /auth/altcha/challenge":
      return json({ error: "altcha is not configured on the virtual relay" }, 501);

    case "POST /auth/register": {
      const email = stringOf(body.email);
      const account = {
        userId: userIdFor(email),
        displayName: stringOf(body.displayName) || userIdFor(email),
      };
      accounts.set(email.toLowerCase(), account);
      // No confirmation link, because there is no mailbox: the dialog goes straight on to logging
      // in with the password just typed, which is the path a dev stack takes too.
      return json({ userId: account.userId, emailVerificationRequired: false });
    }

    case "POST /auth/login": {
      const email = stringOf(body.email);
      // An email nobody registered still signs in. The Sign in tab is a legitimate way into this
      // preview, and refusing it would only ask the previewer to guess a password that is not
      // checked either.
      const account = accounts.get(email.toLowerCase()) ?? {
        userId: userIdFor(email),
        displayName: userIdFor(email),
      };
      return json({ token: TOKEN, refreshToken: REFRESH_TOKEN, ...account });
    }

    case "POST /auth/challenge":
      return json({ challengeId: "virtual-challenge", nonce: NONCE });
    case "POST /auth/verify":
      // Counted, so an e2e can prove a refusal is not retried: these calls never reach the network,
      // where Playwright could have seen them.
      window.__virtualRelayVerifyCalls = (window.__virtualRelayVerifyCalls ?? 0) + 1;
      // 403 with the relay's fixed sentence, exactly as `services/api` answers a revoked device's
      // own key or a suspended account - what the machine-list registry has to tell apart from an
      // outage.
      return verifyRefusal ? json({ error: verifyRefusal }, 403) : json({ token: TOKEN });

    case "POST /auth/devices":
      return json({ deviceId: `device-virtual-${nextDevice()}`, publicKey: stringOf(body.publicKey) });
    case "GET /auth/devices":
      return json([]);

    // Never provisioned, so enrolment takes the first-join branch: it mints recovery material and
    // seals it to the password (the root-wrap route below), so it shows no code. The other branch
    // would ask the previewer for a recovery code that was never issued to them.
    case "GET /auth/recovery/status":
      return json({ provisioned: false, recoveryPublicKey: null, devicesMissingWrap: [] });
    case "POST /auth/recovery/provision":
      return json({});
    // Rotation, so the Account section is exercisable in a preview rather than answering 404 from the
    // default branch. Accepted and discarded: the wrap is opaque even to a real relay, and this one
    // stores nothing, so there is nothing here to be wrong about.
    case "PUT /auth/recovery/code-wrap":
      return noContent();
    // The root sealed to the account password, which a first join stores before it skips the
    // recovery-code screen (#980). Refusing it (the 404 below) is what a relay that lost the wrap
    // looks like, so enrolment falls back to showing the code - a preview would never reach the rail
    // the way a real sign-up does. Accepted and discarded, as the code wrap above is.
    case "PUT /auth/recovery/root-wrap/password":
    case "PUT /auth/recovery/root-wrap/code":
      return noContent();

    default:
      return json({ error: `the virtual relay does not answer ${route}` }, 404);
  }
}

/** `ada@example.com` -> `ada`, so a switcher row reads like a person rather than like a token. */
function userIdFor(email: string): string {
  const local = email.split("@")[0]?.trim() ?? "";
  return local === "" ? "someone" : local.toLowerCase();
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Request bodies here are always the JSON string a relay client just built. */
function readBody(body: BodyInit | null | undefined): Record<string, unknown> {
  if (typeof body !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * A 204, with no body: `new Response(body, { status: 204 })` throws ("Invalid response status
 * code"), and a throw inside this fetch reads to the caller as a relay that refused the request.
 */
function noContent(): Response {
  return new Response(null, { status: 204 });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * The client's half of the ALTCHA proof of work: find the number the server hashed.
 *
 * Shared by the desktop register form (`packages/client/src/altcha/useAltcha.ts`) and the browser
 * sign-up page (`packages/web/src/altcha.ts`), which is why it lives here and is exported as its
 * own subpath, `@cadre/crypto/altcha`: it imports nothing, so the sign-in page gets the solver
 * without the rest of this package. It lived at `packages/client/src/altcha/solve.ts` until the web
 * page needed it too (#745).
 *
 * The server sends a digest and a salt; the number that produces that digest is the work.
 * Verifying costs the server one hash, which is the asymmetry the whole thing runs on.
 *
 * # Why this is written out rather than taking the widget
 *
 * `altcha` ships a web component that does this. It is a styled custom element with its own
 * markup, its own strings and its own theme, none of which match this app's design system, and
 * it arrives with a bundle cost the budget would notice (scripts/bundle-budget.mjs). What is
 * actually needed is the loop below, and the loop is fifteen lines.
 *
 * The wire format is still upstream's exactly, so the *server* stays interoperable with the
 * official widget and every other ALTCHA client. Only the UI is ours.
 *
 * # Cost, honestly
 *
 * `crypto.subtle.digest` per candidate is not fast -- it is an async call with per-call
 * overhead, so a million-wide search is seconds rather than milliseconds. That is why this runs
 * in a worker (see workers/altcha.worker.ts) and reports progress. It is also why the gate is a
 * speed bump rather than a wall; services/api/internal/server/altcha.go says so at length.
 */

/** The v1 challenge, upstream's field names. `maxnumber` is lower-case; see the Go package. */
export interface AltchaChallenge {
  algorithm: "SHA-256";
  challenge: string;
  maxnumber: number;
  salt: string;
  signature: string;
}

/** The v1 solution payload. Exactly five fields -- `maxnumber` is challenge-only. */
export interface AltchaSolution {
  algorithm: string;
  challenge: string;
  number: number;
  salt: string;
  signature: string;
}

export type SolveResult =
  | { ok: true; payload: string; number: number }
  | { ok: false; reason: "not-found" | "aborted" | "unsupported" };

export interface SolveOptions {
  /** 0..1, called occasionally so a progress bar can move. Never called per candidate. */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

/**
 * How many candidates to try between progress reports and abort checks.
 *
 * Checking either per candidate would cost more than the hash. A thousand is small enough that
 * a cancelled solve stops promptly and large enough that the bookkeeping disappears.
 */
const BATCH = 1000;

/**
 * The largest search this will attempt, ten times upstream's default.
 *
 * Not a security bound -- the proof is voluntary work -- but a liveness one: past roughly this
 * many digests the dialog stops looking busy and starts looking broken.
 */
const MAX_SEARCH = 10_000_000;

/**
 * Reads the `expires` the salt carries, so a client can tell staleness from rejection.
 *
 * The expiry is in the *salt* rather than in a field of its own -- `salt?expires=1700000600&` --
 * which is upstream's format and why this parses a query string out of it. Lives here rather than
 * beside either caller because both need it: the desktop dialog arms a timer on it (see
 * useAltcha) and the browser page shows the same "expired, try again" state.
 */
export function expiryOf(challenge: AltchaChallenge): number | null {
  const query = challenge.salt.split("?")[1];
  if (!query) return null;
  const raw = new URLSearchParams(query.replace(/&$/, "")).get("expires");
  if (raw === null || !/^\d+$/.test(raw)) return null;
  return Number(raw) * 1000;
}

const encoder = new TextEncoder();

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  // Hex, lower-case, to match `hex.EncodeToString` on the other side.
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function solveChallenge(
  challenge: AltchaChallenge,
  options: SolveOptions = {},
): Promise<SolveResult> {
  // Only what the server issues. Honouring a `SHA-512` the payload asked for would produce a
  // solution nothing verifies, and the failure would look like a wrong answer rather than a
  // wrong algorithm.
  if (challenge.algorithm !== "SHA-256") return { ok: false, reason: "unsupported" };
  if (options.signal?.aborted) return { ok: false, reason: "aborted" };

  /*
   * The bound is the relay's, and the relay is not yet trusted with an unbounded loop.
   *
   * `maxnumber` arrives in a JSON body that is type-cast, not validated, so `Infinity`, `1e18`
   * or a string all reach here. Any of them is a worker hashing until the window closes, which
   * looks to the user like the app hanging rather than like a bad response. Upstream's default
   * is 1e6; MAX_SEARCH leaves generous headroom above that and still terminates.
   */
  if (!Number.isFinite(challenge.maxnumber) || challenge.maxnumber > MAX_SEARCH) {
    return { ok: false, reason: "unsupported" };
  }
  const max = Math.max(0, Math.floor(challenge.maxnumber));
  for (let number = 0; number <= max; number += 1) {
    // The digest is over the final salt -- trailing delimiter included -- concatenated with the
    // number in decimal. Both halves are places a solver can drift from the format while
    // remaining perfectly consistent with itself, which is why solve.test.ts pins a vector the
    // Go implementation produced.
    if ((await sha256Hex(challenge.salt + String(number))) === challenge.challenge) {
      return { ok: true, number, payload: encodeSolution({ ...toSolution(challenge), number }) };
    }
    if (number % BATCH === 0) {
      if (options.signal?.aborted) return { ok: false, reason: "aborted" };
      options.onProgress?.(max === 0 ? 1 : number / max);
    }
  }
  return { ok: false, reason: "not-found" };
}

function toSolution(challenge: AltchaChallenge): Omit<AltchaSolution, "number"> {
  return {
    algorithm: challenge.algorithm,
    challenge: challenge.challenge,
    salt: challenge.salt,
    signature: challenge.signature,
  };
}

/** Standard base64 of the UTF-8 JSON, which is what `base64.StdEncoding` decodes. */
export function encodeSolution(solution: AltchaSolution): string {
  const json = JSON.stringify(solution);
  // btoa wants a binary string; the JSON is ASCII in practice (hex and digits) but the salt is
  // server-chosen, so it is encoded properly rather than assumed.
  const bytes = encoder.encode(json);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** The inverse, for tests and for anything that wants to look at what it is about to send. */
export function decodeSolution(payload: string): AltchaSolution {
  const binary = atob(payload);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as AltchaSolution;
}

/**
 * `GET /version` — deciding whether an address a user typed is a relay we can sign in to.
 *
 * This is the step immediately before someone types a password, which is what makes it more
 * than a connectivity check: **the origin this function blesses is the origin that receives
 * the credentials.** Everything it refuses, it refuses for that reason.
 *
 * The outcomes are separate because their remedies are. "Couldn't reach it" means check the
 * address or the network; "that isn't a CADRE relay" means the address is someone else's;
 * "this relay needs a newer version" means update the app. A single "something went wrong"
 * is the current behaviour and is the thing being fixed.
 */

/** What a probe concluded. Each variant is a different sentence to put in front of a user. */
export type RelayProbe =
  /**
   * A relay this client will talk to. `insecure` is true when it will do so in cleartext,
   * which only happens after a caller passed `allowInsecure` — see `ProbeOptions`.
   *
   * It is on the *success* variant so that blessing an origin and admitting what is wrong with
   * it are one answer rather than two. Note it is not the channel by which later screens learn
   * this: they are handed a URL, not a probe result, so they call `isInsecureRelayUrl` — which
   * is the same predicate over the same `url`, and would disagree with this field only if one
   * of them were wrong.
   */
  | { kind: "ok"; url: string; apiVersion: string; minClientVersion: string; insecure: boolean }
  /** Not a URL this client will send a password to. See `normalise`. */
  | { kind: "malformed"; detail: string }
  /**
   * Cleartext to a host that is not loopback, and no caller had said that was acceptable.
   *
   * Not a dead end any more: `url` is the origin that would be contacted, so the caller can
   * name it in a warning and re-probe it with `allowInsecure` if the user insists. That
   * second probe is the user's decision being recorded, which is why it is a separate call
   * rather than a flag the first one could have set for itself.
   */
  | { kind: "insecure"; url: string }
  /** Nothing answered, or the answer was an outage. */
  | { kind: "unreachable"; detail: string }
  /** Something answered and it was not a CADRE relay — including a redirect elsewhere. */
  | { kind: "not-cadre" }
  | { kind: "incompatible"; minClientVersion: string };

import { withRequestTimeout } from "./timeout.js";

export interface ProbeOptions {
  fetchImpl?: typeof fetch;
  /**
   * How long to wait for the relay to begin answering. Defaults to {@link RELAY_REQUEST_TIMEOUT_MS}.
   *
   * A parameter so the tests can assert the deadline without waiting fifteen seconds for it, which
   * is the only reason it is not simply the constant.
   */
  timeoutMs?: number;
  /** This build's version. `"dev"` — or anything unparseable — always passes. */
  clientVersion?: string;
  /**
   * Whether a typed `http://` may be tried as-is and followed to `https://`. True in the app;
   * the tests set it false to assert the refusal directly.
   */
  allowUpgrade?: boolean;
  /**
   * Proceed with a cleartext origin instead of refusing it.
   *
   * Only ever set from a click on the warning this refusal produces, never as a default and
   * never inferred from the address. It suppresses the refusal and nothing else: the origin
   * still has to answer `/version` as a CADRE relay, still may not be reached by a
   * cross-origin redirect, and the `ok` it produces is stamped `insecure: true` rather than
   * being allowed to look like an ordinary success.
   */
  allowInsecure?: boolean;
}

/** Loopback is the one place cleartext is normal: every dev relay is `http://localhost`. */
function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost");
}

/**
 * Parse and refuse everything that is not a bare origin.
 *
 * A query or a fragment on a base URL is not a base URL; carried through to `${base}/auth/login`
 * it produces a request nobody predicted. Credentials in the authority are worse: they would be
 * sent to whatever host follows, and the host is the part a reader's eye skips.
 */
function normalise(raw: string): { url: URL } | { error: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { error: "Enter a relay address." };

  // A bare host is what people type. Assuming https rather than http means the guess is
  // always the safe one, and an origin that is really cleartext still works via the upgrade
  // path below when it is loopback.
  const bareHostAndPort = /^[a-z0-9.-]+:\d+(?=$|[/?#])/i.test(trimmed);
  const hasScheme = /^https?:/i.test(trimmed) || (!bareHostAndPort && /^[a-z][a-z0-9+.-]*:/i.test(trimmed));
  const withScheme = hasScheme ? trimmed : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { error: "That is not a valid address." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { error: "A relay address has to start with https://." };
  }
  if (url.username !== "" || url.password !== "") {
    return { error: "Remove the username and password from the address." };
  }
  if (url.search !== "" || url.hash !== "") {
    return { error: "Remove the query and fragment from the address." };
  }
  return { url };
}

/** `https://host:port`, with the trailing slash `URL` insists on removed. */
function originOf(url: URL): string {
  return `${url.protocol}//${url.host}`;
}

/**
 * A three-part numeric compare, and deliberately not a SemVer one.
 *
 * Both sides are this project's own constants, which are `MAJOR.MINOR.PATCH`. Anything else --
 * a prerelease suffix, a git describe, the `"dev"` fallback -- returns null and is treated as
 * compatible by the caller. Fail-open is right here: the check exists to explain a real
 * incompatibility to a real user, and a developer build refusing to talk to its own relay
 * would be a self-inflicted outage.
 */
function compareVersions(left: string, right: string): number | null {
  const parse = (raw: string): number[] | null => {
    const parts = raw.trim().split(".");
    if (parts.length !== 3) return null;
    const numbers = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : Number.NaN));
    return numbers.some(Number.isNaN) ? null : numbers;
  };
  const a = parse(left);
  const b = parse(right);
  if (a === null || b === null) return null;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

interface VersionBody {
  product?: unknown;
  apiVersion?: unknown;
  minClientVersion?: unknown;
}

export async function probeRelay(raw: string, options: ProbeOptions = {}): Promise<RelayProbe> {
  // Deadlined for the reason `withRequestTimeout` gives: without it a relay that accepts the
  // connection and goes quiet leaves this promise pending forever, so the `unreachable` result
  // below - which is exactly the answer the user needs - is never reached and the form just spins.
  const doFetch = withRequestTimeout(options.fetchImpl ?? fetch, options.timeoutMs);
  const clientVersion = options.clientVersion ?? "dev";
  const allowUpgrade = options.allowUpgrade ?? true;
  const allowInsecure = options.allowInsecure ?? false;

  const parsed = normalise(raw);
  if ("error" in parsed) return { kind: "malformed", detail: parsed.error };
  const { url } = parsed;

  // Cleartext to anything but loopback is refused outright, and `allowUpgrade` does not
  // soften that -- it only decides whether a typed `http://` may be *tried* and followed to
  // `https://`. The distinction was wrong here until review caught it: gating the refusal on
  // `!allowUpgrade` meant the production default accepted an origin that answered `/version`
  // over http without redirecting, and the password went out in cleartext to a host this
  // function had just called ok. The final-origin check below is what actually enforces it.
  if (url.protocol === "http:" && !isLoopback(url.hostname) && !allowUpgrade && !allowInsecure) {
    return { kind: "insecure", url: originOf(url) };
  }

  const origin = originOf(url);
  let response: Response;
  try {
    response = await doFetch(`${origin}/version`, { method: "GET", headers: { accept: "application/json" } });
  } catch (err) {
    return { kind: "unreachable", detail: err instanceof Error ? err.message : String(err) };
  }

  // A 404 is "not a CADRE relay", not "temporarily broken": an origin old enough to lack
  // /version lacks every other route this flow needs, so telling the user to try again later
  // would send them back to the same dead end. A 5xx is the opposite -- something is there and
  // is ill -- and "try again" is the right advice for it.
  if (response.status === 404) return { kind: "not-cadre" };
  if (!response.ok) {
    return { kind: "unreachable", detail: `the relay answered ${response.status}` };
  }

  // Where the response actually came from, which is not necessarily where it was sent.
  //
  // `fetch` follows redirects by default, so a hostile origin can redirect *only* `/version`
  // to a genuine relay, pass this check, and then be handed the password by every subsequent
  // request. Comparing the final origin against the requested one closes that: the only
  // redirect allowed is the http -> https upgrade of the same host, which is the one every
  // real deployment performs.
  const landed = response.url ? originOf(new URL(response.url)) : origin;
  const upgraded = origin.replace(/^http:/, "https:");
  if (landed !== origin && !(allowUpgrade && landed === upgraded)) {
    return { kind: "not-cadre" };
  }

  // Whatever route it took, the origin this function is about to bless has to be one a
  // password can be sent to. A remote host that answers `/version` over http without ever
  // redirecting reaches here with `landed === origin`, so the check above passes it -- this is
  // the one that stops it.
  //
  // `allowInsecure` is the one thing that lets it through, and it does not make the origin
  // safe -- it records that a human was shown what is wrong with it and chose to continue.
  // So the fact is carried rather than dropped: it rides out on the `ok` below, and the
  // screens after this one re-derive it from the same URL via `isInsecureRelayUrl`.
  const landedUrl = new URL(landed);
  const insecure = landedUrl.protocol !== "https:" && !isLoopback(landedUrl.hostname);
  if (insecure && !allowInsecure) {
    return { kind: "insecure", url: landed };
  }

  let body: VersionBody;
  try {
    body = (await response.json()) as VersionBody;
  } catch {
    return { kind: "not-cadre" };
  }
  if (body?.product !== "cadre") return { kind: "not-cadre" };

  const apiVersion = typeof body.apiVersion === "string" ? body.apiVersion : "";
  const minClientVersion = typeof body.minClientVersion === "string" ? body.minClientVersion : "";
  // A relay that names no floor is one that has no opinion; null means unparseable on either
  // side. Both pass, for compareVersions' reason.
  if (minClientVersion !== "" && compareVersions(clientVersion, minClientVersion) === -1) {
    return { kind: "incompatible", minClientVersion };
  }

  return { kind: "ok", url: landed, apiVersion, minClientVersion, insecure };
}

/**
 * Whether an address the app has already joined is one it talks to in cleartext.
 *
 * Derived from the URL rather than remembered, because the screens that need it -- the password
 * form, and anything else that later shows a joined server -- are handed a relay URL and not a
 * probe result. Same rule as the probe's own final check, deliberately: loopback is not a
 * warning, every other `http://` is.
 */
export function isInsecureRelayUrl(relayUrl: string): boolean {
  try {
    const url = new URL(relayUrl);
    return url.protocol === "http:" && !isLoopback(url.hostname);
  } catch {
    return false;
  }
}

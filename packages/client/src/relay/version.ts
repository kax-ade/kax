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
  | { kind: "ok"; url: string; apiVersion: string; minClientVersion: string }
  /** Not a URL this client will send a password to. See `normalise`. */
  | { kind: "malformed"; detail: string }
  /** Cleartext to a host that is not loopback. */
  | { kind: "insecure" }
  /** Nothing answered, or the answer was an outage. */
  | { kind: "unreachable"; detail: string }
  /** Something answered and it was not a CADRE relay — including a redirect elsewhere. */
  | { kind: "not-cadre" }
  | { kind: "incompatible"; minClientVersion: string };

export interface ProbeOptions {
  fetchImpl?: typeof fetch;
  /** This build's version. `"dev"` — or anything unparseable — always passes. */
  clientVersion?: string;
  /**
   * Whether a typed `http://` may be tried as-is and followed to `https://`. True in the app;
   * the tests set it false to assert the refusal directly.
   */
  allowUpgrade?: boolean;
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
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;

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
  const doFetch = options.fetchImpl ?? fetch;
  const clientVersion = options.clientVersion ?? "dev";
  const allowUpgrade = options.allowUpgrade ?? true;

  const parsed = normalise(raw);
  if ("error" in parsed) return { kind: "malformed", detail: parsed.error };
  const { url } = parsed;

  // Cleartext to anything but loopback is refused outright, and `allowUpgrade` does not
  // soften that -- it only decides whether a typed `http://` may be *tried* and followed to
  // `https://`. The distinction was wrong here until review caught it: gating the refusal on
  // `!allowUpgrade` meant the production default accepted an origin that answered `/version`
  // over http without redirecting, and the password went out in cleartext to a host this
  // function had just called ok. The final-origin check below is what actually enforces it.
  if (url.protocol === "http:" && !isLoopback(url.hostname) && !allowUpgrade) {
    return { kind: "insecure" };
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
  const landedUrl = new URL(landed);
  if (landedUrl.protocol !== "https:" && !isLoopback(landedUrl.hostname)) {
    return { kind: "insecure" };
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

  return { kind: "ok", url: landed, apiVersion, minClientVersion };
}

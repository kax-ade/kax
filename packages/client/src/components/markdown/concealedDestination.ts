/**
 * A destination, reduced to what a reader would compare.
 *
 * `key` is the whole comparison: **scheme and** host for the web (an `https:` label over an
 * `http:` target is a downgrade the reader did not agree to), and the whole normalised target for
 * `mailto:`/`tel:`, where there is no host and two addresses differ by their path *and query* -
 * `mailto:ops@trusted.test?bcc=attacker.test` is not the address it appears to be.
 */
interface Destination {
  /** Set for http(s) only; the short form to show a reader. */
  host?: string;
  key: string;
  /** The label carries credentials - see `concealedDestination`. */
  userinfo?: boolean;
}

/**
 * Characters that are invisible on screen but not to a URL parser.
 *
 * Without this `https://trusted.exa<ZWSP>mple` reads as the trusted URL, fails `new URL`, and so
 * claims no destination at all - which is a way to have a label that looks like a URL and is not
 * checked against one. They are removed for the *comparison* only; the href handed to
 * `openExternal` is untouched.
 */
const INVISIBLE = /[\u00ad\u200b-\u200f\u2060-\u2064\ufeff]/g;

/**
 * What destination this string *claims*, or undefined if it claims none.
 *
 * The accepted shapes are exactly GFM's autolink literals - a scheme, a `www.` prefix, or a
 * dotted host followed by a path - and that boundary is deliberate. A bare `forward.ts` is
 * indistinguishable from a hostname by shape, and agents label links with filenames constantly,
 * so treating every dotted word as a destination would annotate half the links in a transcript.
 * The cost is stated rather than hidden: a label of `docs.example.com`, with no scheme, no `www.`
 * and no path, is not read as a destination and so is not checked.
 */
function destinationOf(raw: string): Destination | undefined {
  const value = raw.trim().replace(INVISIBLE, "");
  if (!value || /\s/.test(value)) return undefined;
  const web = (url: URL): Destination => ({
    host: url.host.toLowerCase(),
    key: `${url.protocol}//${url.host.toLowerCase()}`,
    userinfo: Boolean(url.username || url.password),
  });
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return undefined;
    }
    if (url.protocol === "http:" || url.protocol === "https:") return web(url);
    return { key: `${url.protocol}${url.pathname}${url.search}`.toLowerCase() };
  }
  if (!/^(?:www\.[^/]|[a-z0-9-]+(?:\.[a-z0-9-]+)+\/)/i.test(value)) return undefined;
  try {
    return web(new URL(`https://${value}`));
  } catch {
    return undefined;
  }
}

/**
 * The destination a link **actually** has, when its own label claims a different one.
 *
 * `[https://trusted.example](https://attacker.example)` is a phishing primitive, and the scheme
 * allowlist above does nothing about it: the target is a perfectly ordinary `https:` URL, so it
 * opens, and what the reader agreed to is the label. This app renders output from an agent that
 * may be compromised or merely wrong, so the label is not evidence of anything.
 *
 * The answer is to **show the real destination beside the label** rather than to make the link
 * inert, and the reason is the inert form's own failure mode: an inert link leaves the *false*
 * URL as the only text on screen and the true one only in a tooltip, so a reader who copies what
 * they see copies the lie. Annotating removes the false claim while leaving a link that is merely
 * oddly authored - a redirect wrapper, a canonical URL used as a label - still reachable. The
 * window is protected either way; that is `Link`'s other half, and it is not weakened here.
 *
 * What is shown is the shortest thing that answers "where does this actually go": the host, or
 * the full `scheme://host` when the hosts agree and only the scheme does not (naming the host
 * again would explain nothing about an `https:` label over an `http:` target).
 */
export function concealedDestination(label: string, target: string): string | undefined {
  const shown = destinationOf(label);
  if (!shown) return undefined;
  const real = destinationOf(target);
  if (!real) return target;
  // Credentials in the *label* are their own lie: `https://trusted.example@attacker.test` reads
  // as the trusted host to anyone who does not parse URLs for a living, and it agrees with an
  // attacker-hosted href by every other measure, so the real host is always worth stating.
  if (shown.userinfo) return real.host ?? real.key;
  if (shown.key === real.key) return undefined;
  return shown.host && shown.host === real.host ? real.key : (real.host ?? real.key);
}

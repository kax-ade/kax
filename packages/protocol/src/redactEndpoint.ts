/**
 * An endpoint with its credentials removed, for anything that leaves the daemon.
 *
 * An endpoint is a URL a user typed, and URLs carry secrets in two places: `user:pass@` userinfo and
 * signed query parameters. The binding is flattened onto `SessionSummary`, which is broadcast to
 * every viewer of a shared machine, and into `binding_changed`, which is archived — so the value
 * that reaches those must not be the one handed to the subprocess. The full endpoint stays in the
 * daemon's own env for the agent.
 *
 * A value with no `scheme://` is returned unchanged: it is not KAX's to reinterpret, and mangling
 * it would make the summary describe something that is not running.
 *
 * Done with string surgery rather than `URL` on purpose — this package declares `lib: ES2022` and
 * is consumed by the browser client as well as the daemon, so it must not depend on a host global.
 */
export function redactEndpoint(endpoint: string): string {
  const schemeEnd = endpoint.indexOf("://");
  if (schemeEnd < 0) return endpoint;
  const authorityStart = schemeEnd + 3;
  const authorityEnd = firstIndexOf(endpoint, ["/", "?", "#"], authorityStart);
  const authority = endpoint.slice(authorityStart, authorityEnd);
  // Userinfo runs to the LAST `@` — a password may legitimately contain one.
  const at = authority.lastIndexOf("@");
  const host = at < 0 ? authority : authority.slice(at + 1);
  // Everything from `?` on: signed URLs carry their credential in the query, and a fragment is
  // never needed to identify an endpoint.
  const tail = endpoint.slice(authorityEnd);
  const query = firstIndexOf(tail, ["?", "#"], 0);
  return `${endpoint.slice(0, authorityStart)}${host}${tail.slice(0, query)}`;
}

function firstIndexOf(value: string, needles: string[], from: number): number {
  let best = value.length;
  for (const needle of needles) {
    const at = value.indexOf(needle, from);
    if (at >= 0 && at < best) best = at;
  }
  return best;
}

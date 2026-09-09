/**
 * What Settings › Connection will accept in the **Registry URL** box.
 *
 * Pure, and separate from {@link createRegistryClient} for the reason `pluginInstallSources.ts` is
 * separate from the Store: this is a refusal drawn *beside a text field*, before anything is stored
 * and long before anything is fetched, so checking it must not need a client, a page or a network.
 *
 * # Why it is the client's own grammar, restated
 *
 * `createRegistryClient` normalises its base and answers `baseUrl: undefined` for one it cannot
 * address — at which point every read fails with "`…` is not an http(s) registry URL" and the
 * catalog is simply empty, with the reason buried in a state nothing draws. A setting that can be
 * saved in a shape the client refuses is a setting that fails silently later, so this refuses it
 * where the person can still fix it. `registryUrl.test.ts` holds the two to each other: everything
 * this accepts must produce a client with a `baseUrl`, and that is a test rather than a comment
 * because the two rules live in different files.
 */

/** Why {@link parseRegistryUrl} refused, as a code the page maps to a sentence. */
export type RegistryUrlRefusal = "empty" | "unparsable" | "scheme" | "tooLong";

export type ParsedRegistryUrl =
  | { ok: true; url: string }
  | { ok: false; reason: RegistryUrlRefusal };

/** The same ceiling `PluginInstallSourceRegistry.registry` carries on the wire. */
const MAX_URL_LENGTH = 2048;

/**
 * Turn what somebody typed into a registry base, or a reason not to keep it.
 *
 * **Trimmed**, which is the whole of the normalisation: a pasted URL routinely arrives with a
 * trailing space or newline, and storing that would put it in the middle of every path built on it.
 * Trailing slashes are *not* stripped here — `createRegistryClient` does that, and doing it twice
 * would be two rules to keep in step for a difference nobody can see.
 *
 * **`http`/`https` only.** The base is fetched by this page and handed to the daemon as
 * `PluginInstallSourceRegistry.registry`, which carries the same guard for the same reason: a scheme
 * some other handler would resolve turns "where do I look this id up" into "read this off the disk".
 *
 * A query or a fragment is refused too, and this is not tidiness: `${base}/registry/v1/plugins`
 * built on `https://r.example?x=1` is `https://r.example?x=1/registry/v1/plugins`, a path inside a
 * query string, which reaches no route at all.
 */
export function parseRegistryUrl(text: string): ParsedRegistryUrl {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty" };
  if (trimmed.length > MAX_URL_LENGTH) return { ok: false, reason: "tooLong" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "unparsable" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "scheme" };
  }
  // Credentials in the authority would be sent to whatever host follows, and the host is the part a
  // reader's eye skips — the same refusal `relay/version.ts` makes about an address a password goes to.
  if (parsed.username !== "" || parsed.password !== "") return { ok: false, reason: "unparsable" };
  if (parsed.search !== "" || parsed.hash !== "") return { ok: false, reason: "unparsable" };
  return { ok: true, url: trimmed };
}

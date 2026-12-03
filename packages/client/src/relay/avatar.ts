/**
 * Profile pictures over HTTP: the two writes a person makes about themselves, and the read every
 * client makes about everybody else.
 *
 * Signatures follow `relay/archive.ts` - `(base, token, ..., fetchImpl = fetch)` - so a caller that
 * already holds a bearer for one relay route holds one for these.
 *
 * # Why the bytes come through `fetch` and not through `<img src>`
 *
 * `GET /users/{id}/avatar` is Bearer-authenticated, and an `<img>` element cannot carry a header.
 * The alternatives were both worse: making the route public would turn a guessable `userId` into a
 * face anybody on the internet could enumerate, and a query-string token would put a credential in
 * every browser cache key and every proxy log. So the bytes are fetched the way every other relay
 * read is, turned into a `blob:` URL, and *that* is what an `<img>` is pointed at.
 *
 * # The cache is the whole reason this is a module and not a hook
 *
 * A presence roster names the same person in every session they are watching, and re-renders on
 * every join, leave and role change. Without a cache each of those is a fetch of the same 20 KB.
 * The key is `userId:version` and the version is a content hash, so an entry can never be stale:
 * a new picture is a new key, and asking for that new key is what revokes the URL under the old one.
 * The eviction is on the *read* rather than only on your own writes, because everybody else's
 * pictures change too and nothing in this client is told when.
 */

import { relayFailure } from "./errors.js";

function avatarBase(base: string): string {
  return base.replace(/\/+$/, "");
}

/** What a write answers: the token to render by, absent once the picture has been removed. */
export interface AvatarVersion {
  version?: string;
}

/**
 * Replace the caller's own picture.
 *
 * There is no `userId` parameter and there is no route that takes one: the server writes
 * `principal.ID` and nothing else, so "may I set this person's avatar" is a question this client
 * cannot get wrong.
 */
export async function putAvatar(
  base: string,
  token: string,
  image: Blob,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchImpl(`${avatarBase(base)}/auth/avatar`, {
    method: "PUT",
    // The declared type is a courtesy; the server sniffs the leading bytes and refuses anything
    // that is not really a PNG, JPEG or WebP whatever this says. See `server/avatar.go`.
    headers: { authorization: `Bearer ${token}`, "content-type": image.type || "application/octet-stream" },
    body: image,
  });
  if (!res.ok) throw await relayFailure("uploading a profile picture", res);
  const body = (await res.json()) as AvatarVersion;
  return body.version ?? "";
}

/** Clear the caller's own picture, reverting them to their initials. Idempotent. */
export async function deleteAvatar(
  base: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchImpl(`${avatarBase(base)}/auth/avatar`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await relayFailure("removing a profile picture", res);
}

/**
 * The in-flight-or-resolved blob URL for one version of one person's picture.
 *
 * Keyed by `relay|userId|version` and not by `userId` alone, because two memberships on different
 * relays are different people who may share an id - and because the version is what makes an entry
 * safe to keep forever.
 */
const cache = new Map<string, Promise<string | undefined>>();

function cacheKey(base: string, userId: string, version: string): string {
  return `${avatarBase(base)}|${userId}|${version}`;
}

/**
 * The one request both readers make.
 *
 * # The version goes in the URL, and it is not decoration
 *
 * The route answers `Cache-Control: private, max-age=31536000, immutable` **only** when `?v=`
 * matches the bytes it is about to send, and that split exists because of this function. A reader
 * that knows the version asks for it and gets a response no cache in the path ever revalidates; the
 * settings row, which has no version to know, asks without one and gets `no-cache` plus `no-store`
 * here so the browser's own HTTP cache does not hold a face the user has just replaced. Sending the
 * bare URL under `immutable` was the bug: the in-memory cache below would correctly re-request a new
 * version, and the browser would answer it from a year-old entry keyed on a URL that never changed.
 */
async function loadBlobUrl(
  base: string,
  token: string,
  userId: string,
  version: string | undefined,
  fetchImpl: typeof fetch,
): Promise<string> {
  const query = version === undefined ? "" : `?v=${encodeURIComponent(version)}`;
  const res = await fetchImpl(`${avatarBase(base)}/users/${encodeURIComponent(userId)}/avatar${query}`, {
    headers: { authorization: `Bearer ${token}` },
    // Only the versionless read opts out. A versioned URL is content-addressed, so letting the
    // browser keep it is the entire point of the token.
    ...(version === undefined ? { cache: "no-store" as RequestCache } : {}),
  });
  if (!res.ok) throw await relayFailure("fetching a profile picture", res);
  return URL.createObjectURL(await res.blob());
}

/**
 * The caller's *current* picture, read without a version and without touching the cache.
 *
 * The settings row needs this and nothing else does. Every other reader learns a version from a
 * presence roster first, and can therefore cache forever; a person looking at their own account
 * page has no roster to learn from - they may be on a server they are not currently connected to -
 * and the one thing they must never be shown is a picture they have already replaced. So this read
 * is uncached by construction rather than by a flag, which is also why it does not *write* the
 * cache: an entry with no version has no key that could later be invalidated.
 */
export async function fetchCurrentAvatarUrl(
  base: string,
  token: string,
  userId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  try {
    return await loadBlobUrl(base, token, userId, undefined, fetchImpl);
  } catch {
    // 404 (no picture) and an unreachable relay collapse together for the same reason they do in
    // `fetchAvatarBlobUrl`: both mean "draw their initial".
    return undefined;
  }
}

/**
 * Fetch somebody's picture and hand back a URL an `<img>` can use.
 *
 * Resolves to `undefined` for the two cases a caller must render identically - the person has no
 * picture (404), or this client cannot reach the relay - because both mean "draw their initials",
 * and a component that had to distinguish them would only be able to draw a broken image for one.
 *
 * A failure is *not* cached: a fetch that failed because the network was down should be retried
 * when the next roster arrives, where a fetch that succeeded never needs to happen again.
 */
export async function fetchAvatarBlobUrl(
  base: string,
  token: string,
  userId: string,
  version: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const key = cacheKey(base, userId, version);
  const held = cache.get(key);
  if (held !== undefined) return held;

  // A version this client has not seen supersedes every version of the same person that it has, so
  // the older entries go before the new one is fetched. Without this the map was append-only for
  // *remote* people - `forgetAvatars` is only ever called for yourself - and a colleague who changed
  // their picture four times over a long session left four decoded images alive in this tab with no
  // key that would ever ask for them again. Cheap because the drop is by prefix and the revoke is
  // deferred to whenever the old promise settles.
  dropAvatars(cacheKey(base, userId, ""));

  const pending: Promise<string | undefined> = loadBlobUrl(base, token, userId, version, fetchImpl).catch(() => {
    if (cache.get(key) === pending) cache.delete(key);
    return undefined;
  });
  cache.set(key, pending);
  return pending;
}

/**
 * Forget every version of one person's picture, revoking the object URLs.
 *
 * Called when *this* user replaces their own avatar: theirs is the only one whose version this
 * client learns before a roster tells it, and leaving the old entry cached would show them their
 * previous picture until the next presence event. Everybody else's superseded versions simply
 * become unreachable keys, which is the correct amount of work for an entry nothing will ask for
 * again.
 */
export function forgetAvatars(base: string, userId: string): void {
  dropAvatars(`${avatarBase(base)}|${userId}|`);
}

/**
 * Evict and revoke every cached entry whose key starts with `prefix`.
 *
 * The shared half of {@link forgetAvatars} and of the supersede step in
 * {@link fetchAvatarBlobUrl} - one place that knows a dropped entry owes a `revokeObjectURL`, so a
 * future third caller cannot forget it.
 */
function dropAvatars(prefix: string): void {
  for (const [key, pending] of cache) {
    if (!key.startsWith(prefix)) continue;
    cache.delete(key);
    // Revoked once it settles rather than immediately: a fetch still in flight has no URL to revoke
    // yet, and revoking one an `<img>` is mid-load on would blank it.
    revokeOnceLoaded(pending);
  }
}

function revokeOnceLoaded(pending: Promise<string | undefined>): void {
  void pending.then((url) => { if (url !== undefined) URL.revokeObjectURL(url); });
}

/** Test seam: drop every cached picture, so one case cannot serve another's blob URL. */
export function clearAvatarCache(): void {
  for (const pending of cache.values()) revokeOnceLoaded(pending);
  cache.clear();
}

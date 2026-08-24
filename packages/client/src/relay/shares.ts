/**
 * The relay user directory, and the 401 every machine-scoped call shares.
 *
 * What used to be here as well - `listShares`, `createShare` and a `ShareInfo` - went with
 * `POST`/`DELETE /machines/:id/shares`, which `relay/permissions.ts` replaces. `GET
 * /machines/:id/shares` still exists on the relay and is deliberately not wrapped here: it serves a
 * *daemon* its roster, and the pane needs the resolved answer instead.
 *
 * Failures go through `relayFailure`, like every other wrapper in this directory, so a caller can
 * render the relay's own explanation rather than a bare "failed (503)".
 *
 * The one exception is 401, which stays {@link NotOwnerError}: the relay answers "not the owner",
 * "no such machine" and "your token expired" with one uniform 401 so machine ids cannot be
 * enumerated, so this layer genuinely cannot say which it was and a caller renders it as a state
 * rather than as an error.
 */
import { relayAuthenticate, type RelayIdentity } from "@cadre/transport/client";
import { relayFailure } from "./errors.js";

export interface RelayUserInfo {
  userId: string;
  displayName: string;
  online: boolean;
}

/** The relay answers "not the owner" with a uniform 401 (no enumeration). */
export class NotOwnerError extends Error {
  constructor() {
    super("only this machine's owner can manage its permissions");
    this.name = "NotOwnerError";
  }
}

async function bearer(relayUrl: string, identity: RelayIdentity, fetchImpl: typeof fetch): Promise<string> {
  return relayAuthenticate(relayUrl, identity.publicKey, identity.secretKey, fetchImpl);
}

export async function listUsers(
  relayUrl: string, identity: RelayIdentity, fetchImpl: typeof fetch = fetch,
): Promise<RelayUserInfo[]> {
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/users`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw await relayFailure("listing users", res);
  return (await res.json()) as RelayUserInfo[];
}

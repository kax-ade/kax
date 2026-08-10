/**
 * The share-management REST calls.
 *
 * Failures go through `relayFailure`, like every other wrapper in this directory. `SharePanel`
 * renders `err.message` straight into the panel, and a bare "listing shares failed (503)" tells the
 * person nothing they can act on - not the relay's own explanation, not whether waiting would help.
 *
 * The one exception is 401, which stays {@link NotOwnerError}: the relay answers "not the owner"
 * and "your token expired" with the same uniform 401 to avoid enumerating machines, so this layer
 * cannot say which it was, and `SharePanel` renders it as a different state rather than as an error.
 */
import { relayAuthenticate, type RelayIdentity } from "@cadre/transport/client";
import type { ShareRole } from "@cadre/protocol";
import { relayFailure } from "./errors.js";

export interface RelayUserInfo {
  userId: string;
  displayName: string;
  online: boolean;
}

export interface ShareInfo {
  machineId: string;
  userId: string;
  role: ShareRole;
  displayName: string;
}

/** The relay answers "not the owner" with a uniform 401 (no enumeration). */
export class NotOwnerError extends Error {
  constructor() {
    super("only this machine's owner can manage shares");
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

export async function listShares(
  relayUrl: string, identity: RelayIdentity, machineId: string, fetchImpl: typeof fetch = fetch,
): Promise<ShareInfo[]> {
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/machines/${machineId}/shares`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 401) throw new NotOwnerError();
  if (!res.ok) throw await relayFailure("listing shares", res);
  const raw = (await res.json()) as { machineId: string; userId: string; role: ShareRole; displayName: string }[];
  return raw.map(({ machineId: m, userId, role, displayName }) => ({ machineId: m, userId, role, displayName }));
}

export async function createShare(
  relayUrl: string, identity: RelayIdentity, machineId: string, userId: string, role: ShareRole,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/machines/${machineId}/shares`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ userId, role }),
  });
  if (res.status === 401) throw new NotOwnerError();
  if (!res.ok) throw await relayFailure("share", res);
}

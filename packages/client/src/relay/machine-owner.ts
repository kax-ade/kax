/**
 * "Do I own this machine?", asked of the relay.
 *
 * There is no cheaper answer. `MachineInfo` carries no owner field, and adding one would contradict
 * `readOwner`'s own reason for existing: `GET /machines/{id}/owner` is deliberately owner-only ("this
 * is the identity a daemon seeds its owner grantee from, not a directory entry",
 * `services/api/internal/relay/machines.go`), and every refusal is the same uniform 401 the relay
 * uses everywhere to avoid enumerating machines. That makes the route an exact ownership probe from
 * a user's bearer token - 200 is "yours", 401 is "not yours, or your token expired" - and the caller
 * must treat those two the same way, because the relay will not say which it was.
 *
 * Shaped like `shares.ts`: `relayFailure` for anything that is not a 401, so a 503 reads as a relay
 * problem rather than as a permission answer.
 */
import { relayAuthenticate, type RelayIdentity } from "@cadre/transport/client";
import type { MachineOwnerResponse } from "@cadre/protocol";
import { relayFailure } from "./errors.js";

/** The owner, or `undefined` when the relay concealed the answer (401). */
export async function readMachineOwner(
  relayUrl: string,
  identity: RelayIdentity,
  machineId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MachineOwnerResponse | undefined> {
  const token = await relayAuthenticate(relayUrl, identity.publicKey, identity.secretKey, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/machines/${encodeURIComponent(machineId)}/owner`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 401) return undefined;
  if (!res.ok) throw await relayFailure("reading a machine's owner", res);
  return (await res.json()) as MachineOwnerResponse;
}

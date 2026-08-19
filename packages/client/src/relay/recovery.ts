import { relayAuthenticate, type RelayIdentity } from "@cadre/transport/client";
import type {
  RecoveryCodeWrapReplaceRequest,
  RecoveryCodeWrapResponse,
  RecoveryProvisionRequest,
  RecoveryStatusResponse,
  RecoveryWrapEntry,
  RecoveryWrapResponse,
} from "@cadre/protocol";
import { relayFailure } from "./errors.js";

async function bearer(relayUrl: string, identity: RelayIdentity, fetchImpl: typeof fetch): Promise<string> {
  return relayAuthenticate(relayUrl, identity.publicKey, identity.secretKey, fetchImpl);
}

export async function provisionRecovery(
  relayUrl: string,
  identity: RelayIdentity,
  body: RecoveryProvisionRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/auth/recovery/provision`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await relayFailure("provisioning recovery", res);
}

export async function getRecoveryStatus(
  relayUrl: string,
  identity: RelayIdentity,
  fetchImpl: typeof fetch = fetch,
): Promise<RecoveryStatusResponse> {
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/auth/recovery/status`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await relayFailure("getting recovery status", res);
  return (await res.json()) as RecoveryStatusResponse;
}

export async function getRecoveryWrap(
  relayUrl: string,
  identity: RelayIdentity,
  deviceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RecoveryWrapResponse | null> {
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/auth/recovery/wrap/${deviceId}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await relayFailure("getting recovery wrap", res);
  return (await res.json()) as RecoveryWrapResponse;
}

export async function postRecoveryWrap(
  relayUrl: string,
  identity: RelayIdentity,
  wrap: RecoveryWrapEntry,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/auth/recovery/wrap`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(wrap),
  });
  if (!res.ok) throw await relayFailure("posting recovery wrap", res);
}

/**
 * Replace the stored code wrap: the same USK, sealed under a new recovery code.
 *
 * A `PUT` on the resource the `GET` below reads, which is the whole safety argument in one line --
 * the body carries the wrap and has no field for `recoveryPublicKey`, so the mistake that would
 * orphan every archive wrap this account owns cannot be made through this call. See
 * `RecoveryCodeWrapReplaceRequest` in the protocol for why that is structural rather than checked.
 *
 * 404 is a real answer and not an error to swallow: it means this account has no recovery key to
 * re-wrap, which the caller must distinguish from a failed write, because the difference decides
 * whether the user's old code still works.
 */
export async function replaceRecoveryCodeWrap(
  relayUrl: string,
  identity: RelayIdentity,
  recoveryCodeWrap: string,
  fetchImpl: typeof fetch = fetch,
): Promise<"replaced" | "not-provisioned"> {
  const token = await bearer(relayUrl, identity, fetchImpl);
  const body: RecoveryCodeWrapReplaceRequest = { recoveryCodeWrap };
  const res = await fetchImpl(`${relayUrl}/auth/recovery/code-wrap`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  if (res.status === 404) return "not-provisioned";
  if (!res.ok) throw await relayFailure("replacing the recovery code", res);
  return "replaced";
}

export async function getRecoveryCodeWrap(
  relayUrl: string,
  identity: RelayIdentity,
  fetchImpl: typeof fetch = fetch,
): Promise<RecoveryCodeWrapResponse | null> {
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/auth/recovery/code-wrap`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await relayFailure("getting recovery code wrap", res);
  return (await res.json()) as RecoveryCodeWrapResponse;
}

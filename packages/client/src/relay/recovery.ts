import { relayAuthenticate, type RelayIdentity } from "@cadre/transport/client";
import type {
  RecoveryCodeWrapResponse,
  RecoveryProvisionRequest,
  RecoveryStatusResponse,
  RecoveryWrapEntry,
  RecoveryWrapResponse,
} from "@cadre/protocol";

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
  if (!res.ok) throw new Error(`provisioning recovery failed (${res.status})`);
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
  if (!res.ok) throw new Error(`getting recovery status failed (${res.status})`);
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
  if (!res.ok) throw new Error(`getting recovery wrap failed (${res.status})`);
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
  if (!res.ok) throw new Error(`posting recovery wrap failed (${res.status})`);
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
  if (!res.ok) throw new Error(`getting recovery code wrap failed (${res.status})`);
  return (await res.json()) as RecoveryCodeWrapResponse;
}

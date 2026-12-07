import { relayAuthenticate, type RelayIdentity } from "@cadre/transport/client";
import type {
  RecoveryCodeWrapReplaceRequest,
  RecoveryCodeWrapResponse,
  RecoveryProvisionRequest,
  RecoveryStatusResponse,
  RecoveryWrapEntry,
  RecoveryWrapResponse,
  RootWrapKind,
  RootWrapPutRequest,
  RootWrapResponse,
} from "@cadre/protocol";
import { t } from "../i18n/index.js";
import { reachable, relayFailure } from "./errors.js";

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

/** Rung-4 account reset request (`POST /auth/recovery/reset`, #996 §4). */
export interface ResetRecoveryRequest {
  recoveryPublicKey: string;
  recoveryCodeWrap: string;
  confirmReset: true;
  keepCurrentDeviceId?: string;
  deviceWraps?: RecoveryWrapEntry[];
}

/** Summary returned by `POST /auth/recovery/reset` (#996 §4). */
export interface ResetRecoveryResponse {
  ok: true;
  revokedDevices: number;
  deregisteredMachines: number;
  tombstonedArchives: number;
}

/**
 * Execute rung-4 account reset (#996 §4): mint a new recovery root on the relay, revoke all other
 * devices, de-register owned machines, and tombstone unopenable encrypted archives.
 */
export async function resetRecoveryIdentity(
  relayUrl: string,
  identity: RelayIdentity,
  body: ResetRecoveryRequest,
  rawFetch: typeof fetch = fetch,
): Promise<ResetRecoveryResponse> {
  const fetchImpl = reachable(rawFetch);
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/auth/recovery/reset`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await relayFailure("resetting recovery identity", res);
  return (await res.json()) as ResetRecoveryResponse;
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

/**
 * Read one wrap of this account's root, or `null` when there is none of that kind.
 *
 * `null` rather than a throw for the 404, because "this account has no password wrap" is an
 * ordinary answer on the sign-in path -- it is what every account looked like before root wraps
 * existed -- and a caller that had to catch would be catching the common case.
 */
export async function getRootWrap(
  relayUrl: string,
  identity: RelayIdentity,
  kind: RootWrapKind,
  rawFetch: typeof fetch = fetch,
): Promise<RootWrapResponse | null> {
  const fetchImpl = reachable(rawFetch);
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/auth/recovery/root-wrap/${kind}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await relayFailure(t("connection.relayErrors.operation.getRootWrap"), res);
  return (await res.json()) as RootWrapResponse;
}

/**
 * Add or replace one wrap of this account's root.
 *
 * `chooseNormalTier` marks a password wrap as the user's explicit switch to normal tier (#872). An
 * account that chose secure tier refuses a password wrap without it, so only the Settings switch
 * sets it; automatic adoption and the stale-wrap heal leave it out.
 */
export async function putRootWrap(
  relayUrl: string,
  identity: RelayIdentity,
  kind: RootWrapKind,
  wrap: string,
  rawFetch: typeof fetch = fetch,
  options: { chooseNormalTier?: boolean } = {},
): Promise<void> {
  const fetchImpl = reachable(rawFetch);
  const token = await bearer(relayUrl, identity, fetchImpl);
  const body: RootWrapPutRequest = options.chooseNormalTier ? { wrap, chooseNormalTier: true } : { wrap };
  const res = await fetchImpl(`${relayUrl}/auth/recovery/root-wrap/${kind}`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await relayFailure(t("connection.relayErrors.operation.storeRootWrap"), res);
}

/**
 * Remove one wrap of this account's root.
 *
 * The relay answers **409** when this is the last remaining wrap, because removing it would
 * destroy every archive the account owns. That is surfaced as a throw rather than swallowed: a
 * caller reaching it has got the tier-switch ordering backwards (the incoming wrap must be written
 * before the outgoing one is dropped), and silently succeeding would hide the bug until someone
 * tried to read an archive months later.
 */
export async function deleteRootWrap(
  relayUrl: string,
  identity: RelayIdentity,
  kind: RootWrapKind,
  rawFetch: typeof fetch = fetch,
): Promise<void> {
  const fetchImpl = reachable(rawFetch);
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/auth/recovery/root-wrap/${kind}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await relayFailure(t("connection.relayErrors.operation.removeRootWrap"), res);
}

/**
 * Store the account root's signature over a device key.
 *
 * A bearer token rather than the challenge/verify handshake the rest of this file uses, because the
 * caller already holds one -- this runs at the end of enrolment -- and the device being certified
 * may not be the one signing the request. In the approval flow the approver certifies *another*
 * device, so a signature-derived identity would be the wrong scope entirely; the relay's gate is
 * "that device belongs to this token's user".
 */
export async function putDeviceCert(
  relayUrl: string,
  token: string,
  deviceId: string,
  cert: string,
  sig: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchImpl(`${relayUrl}/auth/devices/${deviceId}/cert`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ cert, sig }),
  });
  if (!res.ok) throw await relayFailure("storing a device certificate", res);
}

/**
 * One row of `GET /auth/devices`.
 *
 * Exported because two callers now need it -- `enrolment.ts`, which had it file-local, and the
 * approval list, which is a *display* of the same rows. `cert` and `sig` come back with them, so a
 * screen can say whether a device is certified without a second request per device.
 */
export interface DeviceInfoResponse {
  deviceId: string;
  publicKey: string;
  name?: string | null;
  kind?: string | null;
  revokedAt?: string | null;
  createdAt?: string | null;
  cert?: string | null;
  sig?: string | null;
}

/**
 * Every device the relay lists for this account, revoked ones included.
 *
 * Revoked rows are **not** filtered here. The approval list has to be able to say "this device was
 * revoked" rather than silently omitting a row the user can see on another screen, and a caller that
 * wants only live devices can say so. Filtering in the fetch is how the two screens end up
 * disagreeing about what exists.
 */
export async function listDevices(
  relayUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DeviceInfoResponse[]> {
  const res = await fetchImpl(`${relayUrl}/auth/devices`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await relayFailure("listing devices", res);
  return (await res.json()) as DeviceInfoResponse[];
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

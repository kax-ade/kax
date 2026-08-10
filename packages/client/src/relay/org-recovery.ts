import {
  OrgRecoveryShareInfo,
  type OrgRecoveryProvisionRequest,
  type OrgRecoveryShareInfo as OrgRecoveryShareInfoType,
} from "@cadre/protocol";
import { relayFailure } from "./errors.js";

function orgRecoveryUrl(base: string, workspaceId: string, suffix = ""): string {
  const root = base.replace(/\/+$/, "");
  return `${root}/workspaces/${encodeURIComponent(workspaceId)}/org-recovery${suffix}`;
}

export async function provisionOrgRecovery(
  base: string,
  token: string,
  workspaceId: string,
  body: OrgRecoveryProvisionRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchImpl(orgRecoveryUrl(base, workspaceId), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await relayFailure("provisioning org recovery", res);
}

export async function listOrgRecoveryShares(
  base: string,
  token: string,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OrgRecoveryShareInfoType[]> {
  const res = await fetchImpl(orgRecoveryUrl(base, workspaceId, "/shares"), {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await relayFailure("listing org recovery shares", res);
  return OrgRecoveryShareInfo.array().parse(await res.json());
}

export async function getOrgRecoveryShareForMe(
  base: string,
  token: string,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OrgRecoveryShareInfoType[] | null> {
  const res = await fetchImpl(orgRecoveryUrl(base, workspaceId, "/shares/me"), {
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await relayFailure("getting org recovery share", res);
  return OrgRecoveryShareInfo.array().parse(await res.json());
}

export async function deleteOrgRecovery(
  base: string,
  token: string,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchImpl(orgRecoveryUrl(base, workspaceId), {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await relayFailure("deleting org recovery", res);
}

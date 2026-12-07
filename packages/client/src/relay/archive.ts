import {
  ArchiveContentsResponse,
  ArchiveDeleteResponse,
  ArchiveForkResponse,
  ArchiveInfo,
  MachineDecommissionResponse,
  WorkspaceArchivesResponse,
  type ArchiveDeleteResponse as ArchiveDeleteResponseType,
  type ArchiveForkRequest,
  type ArchiveForkResponse as ArchiveForkResponseType,
  type ArchiveContentsResponse as ArchiveContentsResponseType,
  type ArchiveInfo as ArchiveInfoType,
  type KeyGrant,
  type MachineDecommissionResponse as MachineDecommissionResponseType,
  type WorkspaceArchivesResponse as WorkspaceArchivesResponseType,
} from "@cadre/protocol";
import { relayFailure } from "./errors.js";

function archiveUrl(base: string, sessionId: string, suffix = ""): string {
  const root = base.replace(/\/+$/, "");
  return `${root}/archives/${encodeURIComponent(sessionId)}${suffix}`;
}

export async function getArchive(
  base: string,
  token: string,
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ArchiveInfoType | null> {
  const res = await fetchImpl(archiveUrl(base, sessionId), {
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await relayFailure("getting archive", res);
  return ArchiveInfo.parse(await res.json());
}

export async function getArchiveContents(
  base: string,
  token: string,
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ArchiveContentsResponseType> {
  const res = await fetchImpl(archiveUrl(base, sessionId, "/contents"), {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await relayFailure("getting archive contents", res);
  return ArchiveContentsResponse.parse(await res.json());
}

export async function forkArchive(
  base: string,
  token: string,
  sessionId: string,
  body: ArchiveForkRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<ArchiveForkResponseType> {
  const res = await fetchImpl(archiveUrl(base, sessionId, "/fork"), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await relayFailure("fork", res);
  return ArchiveForkResponse.parse(await res.json());
}

export async function deleteArchive(
  base: string,
  token: string,
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ArchiveDeleteResponseType> {
  const res = await fetchImpl(archiveUrl(base, sessionId), {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await relayFailure("deleting archive", res);
  return ArchiveDeleteResponse.parse(await res.json());
}

export async function listWorkspaceArchives(
  base: string,
  token: string,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceArchivesResponseType> {
  const root = base.replace(/\/+$/, "");
  const res = await fetchImpl(`${root}/workspaces/${encodeURIComponent(workspaceId)}/archives`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await relayFailure("listing workspace archives", res);
  return WorkspaceArchivesResponse.parse(await res.json());
}

export async function decommissionMachine(
  base: string,
  token: string,
  machineId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MachineDecommissionResponseType> {
  const root = base.replace(/\/+$/, "");
  const res = await fetchImpl(`${root}/machines/${encodeURIComponent(machineId)}/decommission`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await relayFailure("decommissioning machine", res);
  return MachineDecommissionResponse.parse(await res.json());
}

export async function postKeyGrant(
  base: string,
  token: string,
  grant: KeyGrant,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const root = base.replace(/\/+$/, "");
  const res = await fetchImpl(`${root}/machines/${encodeURIComponent(grant.machineId)}/key-grants`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(grant),
  });
  if (!res.ok) throw await relayFailure("posting key grant", res);
}

/**
 * Resolve the relay's re-sealing grant public key for `machineId` (`GET /machines/{id}/relay-key`,
 * issue #980). Returns `undefined` when the relay does not hold a key for this machine or predates
 * the route.
 */
export async function getMachineRelayKey(
  base: string,
  token: string,
  machineId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const root = base.replace(/\/+$/, "");
  try {
    const res = await fetchImpl(`${root}/machines/${encodeURIComponent(machineId)}/relay-key`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { held?: boolean; publicKey?: unknown };
    return body.held === true && typeof body.publicKey === "string" && body.publicKey.length > 0
      ? body.publicKey
      : undefined;
  } catch {
    return undefined;
  }
}

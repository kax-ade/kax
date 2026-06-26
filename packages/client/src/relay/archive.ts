import {
  ArchiveContentsResponse,
  ArchiveForkResponse,
  ArchiveInfo,
  type ArchiveForkRequest,
  type ArchiveForkResponse as ArchiveForkResponseType,
  type ArchiveContentsResponse as ArchiveContentsResponseType,
  type ArchiveInfo as ArchiveInfoType,
  type KeyGrant,
} from "@cadre/protocol";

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
  if (!res.ok) throw new Error(`getting archive failed (${res.status})`);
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
  if (!res.ok) throw new Error(`getting archive contents failed (${res.status})`);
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
  if (!res.ok) throw new Error(`fork failed: ${res.status} ${await res.text()}`);
  return ArchiveForkResponse.parse(await res.json());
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
  if (!res.ok) throw new Error(`posting key grant failed (${res.status})`);
}

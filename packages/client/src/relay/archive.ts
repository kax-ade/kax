import {
  ArchiveContentsResponse,
  ArchiveInfo,
  type ArchiveContentsResponse as ArchiveContentsResponseType,
  type ArchiveInfo as ArchiveInfoType,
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

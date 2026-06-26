import {
  ArchiveRotateKeyResponse,
  type ArchiveRotateKeyRequest,
  type ArchiveRotateKeyResponse as ArchiveRotateKeyResponseType,
} from "@cadre/protocol";

function archiveUrl(base: string, sessionId: string): string {
  const root = base.replace(/\/+$/, "");
  return `${root}/archives/${encodeURIComponent(sessionId)}/rotate-key`;
}

export async function rotateArchiveKey(
  base: string,
  token: string,
  sessionId: string,
  body: ArchiveRotateKeyRequest = {},
  fetchImpl: typeof fetch = fetch,
): Promise<ArchiveRotateKeyResponseType> {
  const res = await fetchImpl(archiveUrl(base, sessionId), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`archive key rotation failed (${res.status})`);
  return ArchiveRotateKeyResponse.parse(await res.json());
}

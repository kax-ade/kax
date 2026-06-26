import {
  RecoveryShareInfo,
  type RecoveryShareInfo as RecoveryShareInfoType,
  type RecoveryShareProvisionRequest,
} from "@cadre/protocol";

function recoverySharesUrl(base: string, suffix = ""): string {
  const root = base.replace(/\/+$/, "");
  return `${root}/auth/recovery/shares${suffix}`;
}

export async function provisionGuardianShares(
  base: string,
  token: string,
  body: RecoveryShareProvisionRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchImpl(recoverySharesUrl(base), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`provisioning guardian recovery shares failed (${res.status})`);
}

export async function listGuardianShares(
  base: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RecoveryShareInfoType[]> {
  const res = await fetchImpl(recoverySharesUrl(base), {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`listing guardian recovery shares failed (${res.status})`);
  return RecoveryShareInfo.array().parse(await res.json());
}

export async function getGuardianShareFor(
  base: string,
  token: string,
  userId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RecoveryShareInfoType[] | null> {
  const res = await fetchImpl(recoverySharesUrl(base, `/${encodeURIComponent(userId)}`), {
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`getting guardian recovery share failed (${res.status})`);
  return RecoveryShareInfo.array().parse(await res.json());
}

export async function deleteGuardianShares(
  base: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchImpl(recoverySharesUrl(base), {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`deleting guardian recovery shares failed (${res.status})`);
}

import type { WorkspaceArchiveSettingsRequest } from "@cadre/protocol";
import { relayFailure } from "./errors.js";

export interface WorkspaceArchiveSettings {
  id: string;
  name: string;
  archiveEnabled: boolean;
  archiveRetentionDays: number;
  recoveryMode: "none" | "guardians" | "org-key";
  orgRecoveryPublicKey: string | null;
}

export async function updateWorkspaceArchiveSettings(
  base: string,
  token: string,
  workspaceId: string,
  body: WorkspaceArchiveSettingsRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceArchiveSettings> {
  const root = base.replace(/\/+$/, "");
  const res = await fetchImpl(`${root}/workspaces/${encodeURIComponent(workspaceId)}/archive-settings`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await relayFailure("updating archive settings", res);
  return await res.json() as WorkspaceArchiveSettings;
}

import { Storage } from "nsh";
import { RelayAccounts } from "kax-native";
import type { SharedWorkspace } from "./projects";

// Store each pin separately so independent roster refreshes cannot overwrite
// one another. A missing storage backend must not enable public discovery.
const privateWorkspaces = new Set<string>();

export async function resolveWorkspaceTrust(url: string, workspace: SharedWorkspace,
  storage: Pick<typeof Storage, "getItem" | "setItem"> = Storage): Promise<SharedWorkspace> {
  const key = "kax.workspaceTrust.v1:" + JSON.stringify([RelayAccounts.trustEndpoint(url), workspace.workspaceId]);
  if (workspace.trustMode === "private") privateWorkspaces.add(key);
  try {
    if (privateWorkspaces.has(key)) await storage.setItem(key,"private");
    else if (await storage.getItem(key) === "private") privateWorkspaces.add(key);
    return {...workspace,pinnedPrivate:privateWorkspaces.has(key),trustUnknown:false};
  } catch {
    return {...workspace,pinnedPrivate:privateWorkspaces.has(key),trustUnknown:true};
  }
}

export function canManageWorkspace(workspace: SharedWorkspace) {
  return workspace.role === "owner" || workspace.role === "admin";
}

export function discoveryLocked(workspace: SharedWorkspace) {
  return !!workspace.trustUnknown || !!workspace.pinnedPrivate || workspace.trustMode === "private";
}

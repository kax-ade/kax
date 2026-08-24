/**
 * The machine-permissions REST calls: the role grid, the people list, and the two writes.
 *
 * Failures go through `relayFailure` like every other wrapper here, so the pane can render the
 * relay's own explanation rather than a bare status. The one exception is 401, which stays
 * {@link NotOwnerError}: the relay answers "not the owner", "no such machine" and "your token
 * expired" with one uniform 401 so that machine ids cannot be enumerated, so this layer genuinely
 * cannot say which it was and the pane renders it as a state rather than as an error.
 *
 * Note what is *not* here: nothing computes `effective`. The rule -- a denial beats everything,
 * then the grid and the grant union -- is authorization, it is implemented in the relay's role
 * lattice, and a second implementation in the browser would disagree the moment either moved. The
 * read returns the resolved answer beside the settings that produced it for exactly that reason.
 */
import { relayAuthenticate, type RelayIdentity } from "@cadre/transport/client";
import type {
  MachinePermission,
  MachinePermissionSetting,
  MachineRoleGrid,
  WorkspaceRole,
} from "@cadre/protocol";
import { relayFailure } from "./errors.js";
import { NotOwnerError } from "./shares.js";

export interface MachineUserPermission {
  userId: string;
  displayName: string;
  /** `null` for somebody holding a grant without being a member of the machine's workspace. */
  workspaceRole: WorkspaceRole | null;
  /** `null` means *inherit*: no per-user row, so the grid answers alone. */
  grant: MachinePermission | null;
  effective: MachinePermission;
}

export interface MachinePermissions {
  machineId: string;
  /** `null` for a machine in no workspace, whose grid is inert. */
  workspaceId: string | null;
  roles: MachineRoleGrid;
  users: MachineUserPermission[];
}

async function bearer(relayUrl: string, identity: RelayIdentity, fetchImpl: typeof fetch): Promise<string> {
  return relayAuthenticate(relayUrl, identity.publicKey, identity.secretKey, fetchImpl);
}

export async function readMachinePermissions(
  relayUrl: string, identity: RelayIdentity, machineId: string, fetchImpl: typeof fetch = fetch,
): Promise<MachinePermissions> {
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/machines/${machineId}/permissions`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 401) throw new NotOwnerError();
  if (!res.ok) throw await relayFailure("reading this machine's permissions", res);
  return (await res.json()) as MachinePermissions;
}

/**
 * Replace the whole grid.
 *
 * All four roles travel every time, because the route is a whole-grid replace: a partial body would
 * need a merge rule to tell "leave this one alone" from "put it back to the default", for a table
 * that is four rows long.
 */
export async function writeMachineRoleGrid(
  relayUrl: string, identity: RelayIdentity, machineId: string, roles: MachineRoleGrid,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/machines/${machineId}/permissions/roles`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(roles),
  });
  if (res.status === 401) throw new NotOwnerError();
  if (!res.ok) throw await relayFailure("saving the role permissions", res);
}

/** Set or clear one person's grant. `inherit` removes the row and lets the grid answer. */
export async function writeMachineUserPermission(
  relayUrl: string, identity: RelayIdentity, machineId: string, userId: string,
  permission: MachinePermissionSetting, fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const token = await bearer(relayUrl, identity, fetchImpl);
  const res = await fetchImpl(`${relayUrl}/machines/${machineId}/permissions/users/${userId}`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ permission }),
  });
  if (res.status === 401) throw new NotOwnerError();
  if (!res.ok) throw await relayFailure("saving this person's permission", res);
}

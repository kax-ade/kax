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
import { relayAuthenticate, type RelayCredentials, type RelayIdentity } from "@cadre/transport/client";
import type {
  MachineAccess,
  MachineInfo,
  MachinePermission,
  MachinePermissionSetting,
  MachineRoleGrid,
  MachineUpdateRequest,
  SignedShareManifest,
  WorkspaceRole,
  WorkspaceTrustMode,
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
  /** Account root public key (`User.recoveryPublicKey`), when provisioned (#941, #981). */
  upk?: string;
}

export interface MachinePermissions {
  machineId: string;
  /** `null` for a machine in no workspace, whose grid is inert. */
  workspaceId: string | null;
  /**
   * The sharing switch — whether this machine is on offer to anybody but its owner.
   *
   * Not optional here, unlike on `MachineAccess`: this response comes from an owner-only route, so
   * the answer always exists. The grid below it is inert while this is `false`, which is why the two
   * arrive together.
   */
  shared: boolean;
  roles: MachineRoleGrid;
  users: MachineUserPermission[];
  /** Trust mode of this machine's workspace (`trusted` | `private`, #981). */
  trustMode?: WorkspaceTrustMode;
  /** Current owner-signed share-list manifest stored on the relay, if any (#941, #981). */
  shareManifest?: SignedShareManifest | null;
}

async function bearer(
  relayUrl: string,
  identity: RelayIdentity,
  fetchImpl: typeof fetch,
  credentials?: RelayCredentials,
): Promise<string> {
  if (credentials) return credentials.get();
  return relayAuthenticate(relayUrl, identity.publicKey, identity.secretKey, fetchImpl);
}

/**
 * Run one authenticated relay request, invalidating and retrying once on 401 when using a shared
 * {@link RelayCredentials} cache so a token that expired right at the boundary recovers cleanly.
 */
async function authedFetch(
  relayUrl: string,
  identity: RelayIdentity,
  fetchImpl: typeof fetch,
  credentials: RelayCredentials | undefined,
  retryOn401: boolean,
  request: (token: string) => Promise<Response>,
): Promise<Response> {
  const token = await bearer(relayUrl, identity, fetchImpl, credentials);
  const res = await request(token);
  if (res.status === 401 && retryOn401 && credentials) {
    credentials.invalidate(token);
    const fresh = await bearer(relayUrl, identity, fetchImpl, credentials);
    return request(fresh);
  }
  return res;
}

/**
 * What *this* caller may do on each machine they can see — the badge under every machine name.
 *
 * # Not owner-only, so 401 is not {@link NotOwnerError} here
 *
 * Every other call in this file is the owner's editor and treats 401 as "you are not the owner",
 * which is a state the pane renders rather than an error. This one is readable by anybody with a
 * relay token, so a 401 means the token itself is bad and belongs in `relayFailure` with the rest.
 *
 * # Nothing here derives the permission
 *
 * The relay resolves it through the same predicates that gate its own reads and the daemon's
 * writes. Recomputing it from the grid in the browser would be a second answer to one question,
 * and the badge would then confidently describe a machine the user cannot actually reach — which
 * is the bug this route exists to close, reintroduced one layer up.
 */
export async function readMachineAccess(
  relayUrl: string, identity: RelayIdentity, fetchImpl: typeof fetch = fetch, credentials?: RelayCredentials,
): Promise<MachineAccess[]> {
  const res = await authedFetch(relayUrl, identity, fetchImpl, credentials, true, (token) =>
    fetchImpl(`${relayUrl}/machines/access`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  if (!res.ok) throw await relayFailure("reading what you may do on each machine", res);
  return (await res.json()) as MachineAccess[];
}

/**
 * Name this machine within the caller's workspace, or drop the name so it follows its daemon again.
 *
 * `null` is the reset and `""` is a 400 — the relay refuses a blank rather than reading it as a
 * revert, so that a typo and an intent stay different requests. See `MachineUpdateRequest`.
 *
 * 401 is {@link NotOwnerError} here, as it is for the editors below and unlike
 * {@link readMachineAccess}: the route is gated, so a refusal is a state the pane renders rather
 * than an error to surface. The relay's uniform 401 means this layer genuinely cannot tell "not
 * permitted" from "no such machine", and the pane must not claim to.
 *
 * Returns the row *after* the write, so a caller never re-reads to find out what it now has.
 */
export async function renameMachine(
  relayUrl: string, identity: RelayIdentity, machineId: string, name: string | null,
  fetchImpl: typeof fetch = fetch, credentials?: RelayCredentials,
): Promise<MachineInfo> {
  const res = await authedFetch(relayUrl, identity, fetchImpl, credentials, false, (token) =>
    fetchImpl(`${relayUrl}/machines/${machineId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ name } satisfies MachineUpdateRequest),
    }),
  );
  if (res.status === 401) throw new NotOwnerError();
  if (!res.ok) throw await relayFailure("renaming this machine", res);
  return (await res.json()) as MachineInfo;
}

export async function readMachinePermissions(
  relayUrl: string, identity: RelayIdentity, machineId: string, fetchImpl: typeof fetch = fetch,
  credentials?: RelayCredentials,
): Promise<MachinePermissions> {
  const res = await authedFetch(relayUrl, identity, fetchImpl, credentials, false, (token) =>
    fetchImpl(`${relayUrl}/machines/${machineId}/permissions`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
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
  fetchImpl: typeof fetch = fetch, credentials?: RelayCredentials,
): Promise<void> {
  const res = await authedFetch(relayUrl, identity, fetchImpl, credentials, false, (token) =>
    fetchImpl(`${relayUrl}/machines/${machineId}/permissions/roles`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(roles),
    }),
  );
  if (res.status === 401) throw new NotOwnerError();
  if (!res.ok) throw await relayFailure("saving the role permissions", res);
}

/**
 * Flip the sharing switch: whether this machine is on offer to anybody but its owner.
 *
 * Owner-only, so 401 is {@link NotOwnerError} like the two grid writes beside it rather than a bad
 * token — the relay conceals "not the owner", "no such machine" and "expired" behind one 401 so that
 * machine ids cannot be enumerated, and this layer genuinely cannot say which it was.
 *
 * The **target state** travels, not a toggle: a client sending "the opposite of what I last saw"
 * loses an update against a second window, and naming the state makes the write idempotent. Writing
 * the value it already has is accepted and announces nothing.
 *
 * Nothing here is optimistic. The two callers re-read after this resolves — the settings section
 * through its own reload, the row toggle through `controller.refreshMachineAccess()` — which is
 * `PermissionsSection`'s standing rule: a refused change must not linger on screen as though it had
 * applied.
 */
export async function writeMachineSharing(
  relayUrl: string, identity: RelayIdentity, machineId: string, shared: boolean,
  fetchImpl: typeof fetch = fetch, credentials?: RelayCredentials,
): Promise<void> {
  const res = await authedFetch(relayUrl, identity, fetchImpl, credentials, false, (token) =>
    fetchImpl(`${relayUrl}/machines/${machineId}/sharing`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ shared }),
    }),
  );
  if (res.status === 401) throw new NotOwnerError();
  if (!res.ok) throw await relayFailure(shared ? "sharing this machine" : "un-sharing this machine", res);
}

/** Set or clear one person's grant. `inherit` removes the row and lets the grid answer. */
export async function writeMachineUserPermission(
  relayUrl: string, identity: RelayIdentity, machineId: string, userId: string,
  permission: MachinePermissionSetting, fetchImpl: typeof fetch = fetch,
  credentials?: RelayCredentials,
): Promise<void> {
  const res = await authedFetch(relayUrl, identity, fetchImpl, credentials, false, (token) =>
    fetchImpl(`${relayUrl}/machines/${machineId}/permissions/users/${userId}`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ permission }),
    }),
  );
  if (res.status === 401) throw new NotOwnerError();
  if (!res.ok) throw await relayFailure("saving this person's permission", res);
}

/** Upload an owner-root-signed share-list manifest: `PUT /machines/{id}/share-manifest` (#941, #981). */
export async function writeMachineShareManifest(
  relayUrl: string,
  identity: RelayIdentity,
  machineId: string,
  signed: SignedShareManifest,
  fetchImpl: typeof fetch = fetch,
  credentials?: RelayCredentials,
): Promise<SignedShareManifest> {
  const res = await authedFetch(relayUrl, identity, fetchImpl, credentials, false, (token) =>
    fetchImpl(`${relayUrl}/machines/${machineId}/share-manifest`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(signed),
    }),
  );
  if (res.status === 401) throw new NotOwnerError();
  if (!res.ok) throw await relayFailure("signing and applying the share list", res);
  return (await res.json()) as SignedShareManifest;
}

import { relayAuthenticate } from "@cadre/transport/client";
import type {
  CheckoutCreateRequest,
  OrgCheckoutInfo,
  OrgProjectNode,
  OrgTree,
  OrgWorkspaceNode,
  RedeemableRole,
  WorkspaceInfo,
  WorkspaceInviteResponse,
  WorkspaceMemberInfo,
  WorkspaceRole,
} from "@cadre/protocol";
import type { RelayUser } from "../store/store.js";

async function bearer(relayUser: RelayUser, fetchImpl: typeof fetch): Promise<string> {
  return relayAuthenticate(relayUser.relayUrl, relayUser.publicKey, relayUser.secretKey, fetchImpl);
}

async function jsonRequest<T>(
  relayUser: RelayUser,
  path: string,
  init: RequestInit,
  label: string,
  fetchImpl: typeof fetch,
): Promise<T> {
  const token = await bearer(relayUser, fetchImpl);
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const res = await fetchImpl(`${relayUser.relayUrl}${path}`, { ...init, headers });
  if (!res.ok) throw new Error(`${label} failed (${res.status})`);
  return (await res.json()) as T;
}

export async function fetchOrgTree(relayUser: RelayUser, fetchImpl: typeof fetch = fetch): Promise<OrgTree> {
  return jsonRequest<OrgTree>(relayUser, "/org", {}, "fetch org tree", fetchImpl);
}

export async function createCheckout(
  relayUser: RelayUser,
  projectId: string,
  body: CheckoutCreateRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<OrgCheckoutInfo> {
  return jsonRequest<OrgCheckoutInfo>(
    relayUser,
    `/projects/${encodeURIComponent(projectId)}/checkouts`,
    { method: "POST", body: JSON.stringify(body) },
    "create checkout",
    fetchImpl,
  );
}

export async function deleteCheckout(
  relayUser: RelayUser,
  checkoutId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await jsonRequest<unknown>(
    relayUser,
    `/checkouts/${encodeURIComponent(checkoutId)}`,
    { method: "DELETE" },
    "delete checkout",
    fetchImpl,
  );
}

export async function createOrgWorkspace(
  relayUser: RelayUser,
  body: { name: string },
  fetchImpl: typeof fetch = fetch,
): Promise<OrgWorkspaceNode> {
  const workspace = await jsonRequest<Omit<OrgWorkspaceNode, "projects">>(
    relayUser,
    "/workspaces",
    { method: "POST", body: JSON.stringify(body) },
    "create workspace",
    fetchImpl,
  );
  return { ...workspace, projects: [] };
}

export async function createOrgProject(
  relayUser: RelayUser,
  workspaceId: string,
  body: { name: string },
  fetchImpl: typeof fetch = fetch,
): Promise<OrgProjectNode> {
  const project = await jsonRequest<Omit<OrgProjectNode, "checkouts">>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/projects`,
    { method: "POST", body: JSON.stringify(body) },
    "create project",
    fetchImpl,
  );
  return { ...project, checkouts: [] };
}

export async function consumeWorkspaceInvite(
  relayUser: RelayUser,
  code: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceInfo> {
  return jsonRequest<WorkspaceInfo>(
    relayUser,
    "/invites/workspace/consume",
    { method: "POST", body: JSON.stringify({ code }) },
    "consume workspace invite",
    fetchImpl,
  );
}

/**
 * Mint a single-use invite to a workspace: `POST /workspaces/{id}/invites`.
 *
 * The role is bounded by `RedeemableRole` rather than `WorkspaceRole` because the relay bounds it
 * too - an `owner`-roled invite is a 400 - and the bound exists to stop a workspace admin minting a
 * credential that outranks them and redeeming it themselves. See `RedeemableRole` in the protocol.
 *
 * The relay decides the TTL (`deps.inviteTtlMs`, 15 minutes by default) and reports it in
 * `expiresAt`; nothing here guesses at one.
 */
export async function createWorkspaceInvite(
  relayUser: RelayUser,
  workspaceId: string,
  role: RedeemableRole,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceInviteResponse> {
  return jsonRequest<WorkspaceInviteResponse>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/invites`,
    { method: "POST", body: JSON.stringify({ role }) },
    "create workspace invite",
    fetchImpl,
  );
}

/** Everyone in a workspace and their role: `GET /workspaces/{id}/members`. A viewer sees the list. */
export async function listWorkspaceMembers(
  relayUser: RelayUser,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceMemberInfo[]> {
  return jsonRequest<WorkspaceMemberInfo[]>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/members`,
    {},
    "list workspace members",
    fetchImpl,
  );
}

/**
 * Add someone who already has an account on this relay: `POST /workspaces/{id}/members`.
 *
 * Needs a `userId`, so it can only reach people the directory already lists - which is why the
 * invite link, not this, is the route for someone who has never signed in here.
 */
export async function addWorkspaceMember(
  relayUser: RelayUser,
  workspaceId: string,
  body: { userId: string; role: WorkspaceRole },
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceMemberInfo> {
  return jsonRequest<WorkspaceMemberInfo>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/members`,
    { method: "POST", body: JSON.stringify(body) },
    "add workspace member",
    fetchImpl,
  );
}

/** Change a member's role: `PATCH /workspaces/{id}/members/{userId}`. An owner target is a 409. */
export async function setWorkspaceMemberRole(
  relayUser: RelayUser,
  workspaceId: string,
  userId: string,
  role: WorkspaceRole,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceMemberInfo> {
  return jsonRequest<WorkspaceMemberInfo>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
    { method: "PATCH", body: JSON.stringify({ role }) },
    "set workspace member role",
    fetchImpl,
  );
}

/** Remove a member: `DELETE /workspaces/{id}/members/{userId}`. An owner target is a 409. */
export async function removeWorkspaceMember(
  relayUser: RelayUser,
  workspaceId: string,
  userId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await jsonRequest<unknown>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
    "remove workspace member",
    fetchImpl,
  );
}

/** Rename a workspace: `PATCH /workspaces/{id}`. Manager-only, and echoes the caller's role. */
export async function renameWorkspace(
  relayUser: RelayUser,
  workspaceId: string,
  name: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceInfo> {
  return jsonRequest<WorkspaceInfo>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}`,
    { method: "PATCH", body: JSON.stringify({ name }) },
    "rename workspace",
    fetchImpl,
  );
}

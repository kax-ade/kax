import { relayAuthenticate, type RelayCredentials } from "@cadre/transport/client";
import type {
  CheckoutCreateRequest,
  OrgCheckoutInfo,
  OrgProjectInfo,
  OrgProjectNode,
  OrgTree,
  OrgWorkspaceNode,
  PublicWorkspaceSummary,
  RedeemableRole,
  WorkspaceInfo,
  WorkspaceInvitationInfo,
  WorkspaceInviteLinkCreateRequest,
  WorkspaceInviteLinkInfo,
  WorkspaceInviteResponse,
  WorkspaceJoinRequestInfo,
  WorkspaceMemberInfo,
  WorkspaceRole,
  WorkspaceTrustMode,
  WorkspaceUpdateRequest,
} from "@cadre/protocol";
import type { RelayUser } from "../store/store.js";
import { reachable } from "./errors.js";

async function bearer(relayUser: RelayUser, fetchImpl: typeof fetch, credentials?: RelayCredentials): Promise<string> {
  if (credentials) return credentials.get();
  return relayAuthenticate(relayUser.relayUrl, relayUser.publicKey, relayUser.secretKey, fetchImpl);
}

/**
 * An org call the relay refused, with the refusal still attached.
 *
 * Every one of these routes used to throw `new Error("<label> failed (<status>)")`, discarding the
 * body. Two things went with it:
 *
 * - **The relay's own sentence.** Its errors are `{"error": "..."}`, and that string is the only part
 *   of a refusal a reader can act on. The surfaces that report these -- machine settings' notice
 *   line, the add-project dialog's error line -- could only say `(409)`.
 * - **The fields a refusal carries on purpose.** `POST /checkouts` answers 409 with `projectId`,
 *   `projectName` and `checkoutId` *precisely* so the client can offer to move the folder without a
 *   second round trip (#379). Discarding the body made that design unreachable (#383).
 *
 * `body` is the parsed object and nothing is promised about its keys, because the relay omits the
 * holder fields when it cannot name the holder -- their absence is a disclosure decision, not a
 * malformed response. A caller reads them defensively or not at all.
 */
export class RelayOrgError extends Error {
  readonly status: number;
  /** The relay's `error` string, when it sent one. */
  readonly detail: string | undefined;
  /** Everything the body carried, for the callers that need more than the sentence. */
  readonly body: Record<string, unknown>;

  constructor(label: string, status: number, body: Record<string, unknown>) {
    const detail = typeof body.error === "string" ? body.error : undefined;
    // The label stays in the message even when there is a sentence: one notice line reports several
    // different calls, and "folder already checked out" alone does not say what was being attempted.
    super(detail === undefined ? `${label} failed (${status})` : `${label} failed (${status}): ${detail}`);
    this.name = "RelayOrgError";
    this.status = status;
    this.detail = detail;
    this.body = body;
  }
}

async function jsonRequest<T>(
  relayUser: RelayUser,
  path: string,
  init: RequestInit,
  label: string,
  rawFetch: typeof fetch,
  credentials?: RelayCredentials,
): Promise<T> {
  // A rejection tagged where it happens, so the Members screen can say "could not reach the relay"
  // in the reader's language without mistaking a misread answer for a network outage (#1104).
  const fetchImpl = reachable(rawFetch);
  const attempt = async () => {
    const token = await bearer(relayUser, fetchImpl, credentials);
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const res = await fetchImpl(`${relayUser.relayUrl}${path}`, { ...init, headers });
    return { token, res };
  };
  const first = await attempt();
  let res = first.res;
  // If a shared cached token was rejected (e.g. expired right at the boundary), invalidate it and
  // retry once with a freshly minted token.
  if (res.status === 401 && credentials) {
    credentials.invalidate(first.token);
    ({ res } = await attempt());
  }
  if (!res.ok) {
    /*
      A body that will not parse is not a second failure to report. A proxy's HTML error page, or a
      502 with nothing in it, would otherwise replace a useful status with an unrelated
      `SyntaxError` -- so the status survives on its own and `detail` is simply absent.
    */
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = await res.json();
      if (parsed !== null && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch {
      // Left empty on purpose; see above.
    }
    throw new RelayOrgError(label, res.status, body);
  }
  return (await res.json()) as T;
}

export async function fetchOrgTree(
  relayUser: RelayUser,
  fetchImpl: typeof fetch = fetch,
  credentials?: RelayCredentials,
): Promise<OrgTree> {
  return jsonRequest<OrgTree>(relayUser, "/org", {}, "fetch org tree", fetchImpl, credentials);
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
  body: { name: string; trustMode?: WorkspaceTrustMode },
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

/**
 * Rename a project: `PATCH /projects/{id}`.
 *
 * The relay gate is `canManageProject` -- a workspace owner/admin, **or** a managing row in
 * `WorkspaceProjectMember` -- which is a strictly wider set than the workspace role an `OrgTree`
 * carries. So a caller this returns 401 to is not necessarily one the org tree could have predicted,
 * and the UI that offers this must treat the refusal as the answer rather than as a surprise.
 *
 * Answers the project row alone (`OrgProjectInfo`), with no checkouts on it: renaming touches
 * nothing else, and the caller already holds the tree that has them.
 */
export async function renameOrgProject(
  relayUser: RelayUser,
  projectId: string,
  name: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OrgProjectInfo> {
  return jsonRequest<OrgProjectInfo>(
    relayUser,
    `/projects/${encodeURIComponent(projectId)}`,
    { method: "PATCH", body: JSON.stringify({ name }) },
    "rename project",
    fetchImpl,
  );
}

/**
 * Delete a project: `DELETE /projects/{id}`.
 *
 * The relay removes the project, its checkouts and its members and unlinks its sessions in one
 * transaction (`org.DeleteWorkspaceProject`), so there is nothing for the caller to retract first.
 * It does **not** reach any machine: a daemon project a checkout stood for stays registered there,
 * which is the same rule a move follows (`addFolder`) -- the relay's row is what files a folder under
 * a project, and the machine's record is only what makes the folder usable.
 *
 * Gated by `canManageProject`, as {@link renameOrgProject} is, and for the same reason the caller
 * must treat a refusal as the answer.
 */
export async function deleteOrgProject(
  relayUser: RelayUser,
  projectId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await jsonRequest<unknown>(
    relayUser,
    `/projects/${encodeURIComponent(projectId)}`,
    { method: "DELETE" },
    "delete project",
    fetchImpl,
  );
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

/** Mint a multi-use workspace invite link: `POST /workspaces/{id}/invite-links` (#999 §2). */
export async function createWorkspaceInviteLink(
  relayUser: RelayUser,
  workspaceId: string,
  body: Partial<WorkspaceInviteLinkCreateRequest>,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceInviteLinkInfo> {
  return jsonRequest<WorkspaceInviteLinkInfo>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/invite-links`,
    { method: "POST", body: JSON.stringify(body) },
    "create workspace invite link",
    fetchImpl,
  );
}

/** List a workspace's multi-use invite links and redemptions: `GET /workspaces/{id}/invite-links`. */
export async function listWorkspaceInviteLinks(
  relayUser: RelayUser,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceInviteLinkInfo[]> {
  return jsonRequest<WorkspaceInviteLinkInfo[]>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/invite-links`,
    {},
    "list workspace invite links",
    fetchImpl,
  );
}

/** Revoke a multi-use invite link: `DELETE /workspaces/{id}/invite-links/{linkId}`. */
export async function revokeWorkspaceInviteLink(
  relayUser: RelayUser,
  workspaceId: string,
  linkId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await jsonRequest<unknown>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/invite-links/${encodeURIComponent(linkId)}`,
    { method: "DELETE" },
    "revoke workspace invite link",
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

export function listProjectMembers(server: RelayUser, projectId: string, fetchImpl: typeof fetch = fetch) {
  return jsonRequest<WorkspaceMemberInfo[]>(server, `/projects/${encodeURIComponent(projectId)}/members`,
    {}, "list project members", fetchImpl);
}

/** POST upserts an override; DELETE restores the user's inherited workspace role. */
export async function setProjectMemberRole(
  server: RelayUser, projectId: string, userId: string, role: RedeemableRole | undefined, fetchImpl: typeof fetch = fetch,
) {
  const path = `/projects/${encodeURIComponent(projectId)}/members`;
  await jsonRequest<unknown>(server, role === undefined ? `${path}/${encodeURIComponent(userId)}` : path,
    role === undefined ? { method: "DELETE" } : { method: "POST", body: JSON.stringify({ userId, role }) },
    "set project member role", fetchImpl);
}

export function transferProjectOwnership(server: RelayUser, projectId: string, userId: string, fetchImpl: typeof fetch = fetch) {
  return jsonRequest<WorkspaceMemberInfo>(server, `/projects/${encodeURIComponent(projectId)}/transfer-ownership`,
    { method: "POST", body: JSON.stringify({ userId }) }, "transfer project ownership", fetchImpl);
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
  return updateWorkspace(relayUser, workspaceId, { name }, fetchImpl);
}

/** Update workspace name, visibility, and/or description: `PATCH /workspaces/{id}`. */
export async function updateWorkspace(
  relayUser: RelayUser,
  workspaceId: string,
  patch: WorkspaceUpdateRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceInfo> {
  return jsonRequest<WorkspaceInfo>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}`,
    { method: "PATCH", body: JSON.stringify(patch) },
    "update workspace",
    fetchImpl,
  );
}

/** Create an addressed invitation for a user by email or userId: `POST /workspaces/{id}/invitations`. */
export async function createWorkspaceInvitation(
  relayUser: RelayUser,
  workspaceId: string,
  body: { email?: string; userId?: string; role: RedeemableRole },
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceInvitationInfo> {
  return jsonRequest<WorkspaceInvitationInfo>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/invitations`,
    { method: "POST", body: JSON.stringify(body) },
    "create workspace invitation",
    fetchImpl,
  );
}

/** List pending addressed invitations for a workspace (manager-only): `GET /workspaces/{id}/invitations`. */
export async function listWorkspaceInvitations(
  relayUser: RelayUser,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceInvitationInfo[]> {
  return jsonRequest<WorkspaceInvitationInfo[]>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/invitations`,
    {},
    "list workspace invitations",
    fetchImpl,
  );
}

/** List pending addressed invitations addressed to the current user: `GET /invitations`. */
export async function listMyInvitations(
  relayUser: RelayUser,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceInvitationInfo[]> {
  return jsonRequest<WorkspaceInvitationInfo[]>(
    relayUser,
    "/invitations",
    {},
    "list invitations",
    fetchImpl,
  );
}

/** Accept an addressed invitation: `POST /invitations/{id}/accept`. */
export async function acceptWorkspaceInvitation(
  relayUser: RelayUser,
  invitationId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceInfo> {
  return jsonRequest<WorkspaceInfo>(
    relayUser,
    `/invitations/${encodeURIComponent(invitationId)}/accept`,
    { method: "POST" },
    "accept workspace invitation",
    fetchImpl,
  );
}

/** Decline an addressed invitation: `POST /invitations/{id}/decline`. */
export async function declineWorkspaceInvitation(
  relayUser: RelayUser,
  invitationId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await jsonRequest<unknown>(
    relayUser,
    `/invitations/${encodeURIComponent(invitationId)}/decline`,
    { method: "POST" },
    "decline workspace invitation",
    fetchImpl,
  );
}

/** List discoverable public workspaces (authenticated user required): `GET /workspaces/public`. */
export async function listPublicWorkspaces(
  relayUser: RelayUser,
  fetchImpl: typeof fetch = fetch,
): Promise<PublicWorkspaceSummary[]> {
  return jsonRequest<PublicWorkspaceSummary[]>(
    relayUser,
    "/workspaces/public",
    {},
    "list public workspaces",
    fetchImpl,
  );
}

/** Submit a join request to a public workspace: `POST /workspaces/{id}/join-requests`. */
export async function createWorkspaceJoinRequest(
  relayUser: RelayUser,
  workspaceId: string,
  message?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceJoinRequestInfo> {
  return jsonRequest<WorkspaceJoinRequestInfo>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/join-requests`,
    { method: "POST", body: JSON.stringify(message ? { message } : {}) },
    "request to join workspace",
    fetchImpl,
  );
}

/** List pending join requests for a workspace (manager-only): `GET /workspaces/{id}/join-requests`. */
export async function listWorkspaceJoinRequests(
  relayUser: RelayUser,
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceJoinRequestInfo[]> {
  return jsonRequest<WorkspaceJoinRequestInfo[]>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/join-requests`,
    {},
    "list workspace join requests",
    fetchImpl,
  );
}

/** Approve (as viewer) or deny a pending join request: `PATCH /workspaces/{id}/join-requests/{userId}`. */
export async function decideWorkspaceJoinRequest(
  relayUser: RelayUser,
  workspaceId: string,
  userId: string,
  decision: "approve" | "deny",
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceJoinRequestInfo> {
  return jsonRequest<WorkspaceJoinRequestInfo>(
    relayUser,
    `/workspaces/${encodeURIComponent(workspaceId)}/join-requests/${encodeURIComponent(userId)}`,
    { method: "PATCH", body: JSON.stringify({ decision }) },
    "decide workspace join request",
    fetchImpl,
  );
}

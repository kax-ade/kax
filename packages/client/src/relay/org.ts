import { relayAuthenticate } from "@cadre/transport/client";
import type {
  CheckoutCreateRequest,
  OrgCheckoutInfo,
  OrgProjectNode,
  OrgTree,
  OrgWorkspaceNode,
  WorkspaceInfo,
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

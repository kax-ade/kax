import {
  SelectionMemoryConflictResponse,
  SelectionMemoryGetResponse,
  SelectionMemoryPutResponse,
  type SelectionMemoryPutRequest,
} from "@cadre/protocol";
import { relayAuthenticate, type RelayCredentials } from "@cadre/transport/client";
import type { RelayUser } from "../store/store.js";
import { reachable } from "./errors.js";
import { RelayOrgError } from "./org.js";

/** Thrown when a relay does not serve the roaming selection-memory endpoint (405/501, or 404 on PUT). */
export class SelectionMemoryUnsupportedError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`selection memory roaming unsupported (${status})`);
    this.name = "SelectionMemoryUnsupportedError";
    this.status = status;
  }
}

export type PutSelectionMemoryOutcome =
  | { ok: true; version: number; updatedAt: string }
  | { ok: false; conflict: SelectionMemoryConflictResponse };

async function bearer(
  relayUser: RelayUser,
  fetchImpl: typeof fetch,
  credentials?: RelayCredentials,
): Promise<string> {
  if (credentials) return credentials.get();
  return relayAuthenticate(relayUser.relayUrl, relayUser.publicKey, relayUser.secretKey, fetchImpl);
}

async function authedFetch(
  relayUser: RelayUser,
  init: RequestInit,
  rawFetch: typeof fetch,
  credentials?: RelayCredentials,
): Promise<Response> {
  const fetchImpl = reachable(rawFetch);
  const attempt = async () => {
    const token = await bearer(relayUser, fetchImpl, credentials);
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const res = await fetchImpl(`${relayUser.relayUrl}/users/me/selection-memory`, { ...init, headers });
    return { token, res };
  };
  const first = await attempt();
  if (first.res.status === 401 && credentials) {
    credentials.invalidate(first.token);
    return (await attempt()).res;
  }
  return first.res;
}

/**
 * Fetch the authenticated user's roamed scope selection memory (`GET /users/me/selection-memory`).
 * Returns `null` on 404 (authoritative "never written yet").
 */
export async function fetchSelectionMemory(
  relayUser: RelayUser,
  fetchImpl: typeof fetch = fetch,
  credentials?: RelayCredentials,
): Promise<SelectionMemoryGetResponse | null> {
  const res = await authedFetch(relayUser, { method: "GET" }, fetchImpl, credentials);
  if (res.status === 404) return null;
  if (res.status === 405 || res.status === 501) throw new SelectionMemoryUnsupportedError(res.status);
  if (!res.ok) {
    const body = await safeJson(res);
    throw new RelayOrgError("fetch selection memory", res.status, body);
  }
  const parsed = SelectionMemoryGetResponse.safeParse(await res.json());
  if (!parsed.success) {
    throw new RelayOrgError("fetch selection memory", res.status, { error: "malformed selection memory response" });
  }
  return parsed.data;
}

/**
 * Persist the authenticated user's roamed scope selection memory (`PUT /users/me/selection-memory`)
 * under optimistic lineage concurrency (`baseUpdatedAt`).
 */
export async function putSelectionMemory(
  relayUser: RelayUser,
  body: SelectionMemoryPutRequest,
  fetchImpl: typeof fetch = fetch,
  credentials?: RelayCredentials,
): Promise<PutSelectionMemoryOutcome> {
  const res = await authedFetch(
    relayUser,
    { method: "PUT", body: JSON.stringify(body) },
    fetchImpl,
    credentials,
  );
  if (res.status === 404 || res.status === 405 || res.status === 501) {
    throw new SelectionMemoryUnsupportedError(res.status);
  }
  if (res.status === 409) {
    const raw = await safeJson(res);
    const parsed = SelectionMemoryConflictResponse.safeParse(raw);
    if (parsed.success) {
      return { ok: false, conflict: parsed.data };
    }
    // Older/unexpected 409 body: signal caller to re-GET cleanly with schema-valid `null`.
    return {
      ok: false,
      conflict: {
        error: typeof raw.error === "string" ? raw.error : "selection memory conflict",
        version: 1,
        state: { projects: {}, machines: {}, sessions: {} },
        updatedAt: null,
      },
    };
  }
  if (!res.ok) {
    const raw = await safeJson(res);
    throw new RelayOrgError("save selection memory", res.status, raw);
  }
  const parsed = SelectionMemoryPutResponse.safeParse(await res.json());
  if (!parsed.success) {
    throw new RelayOrgError("save selection memory", res.status, { error: "malformed selection memory response" });
  }
  return { ok: true, version: parsed.data.version, updatedAt: parsed.data.updatedAt };
}

async function safeJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await res.json();
    if (parsed !== null && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch {
    // Empty or non-JSON error body.
  }
  return {};
}

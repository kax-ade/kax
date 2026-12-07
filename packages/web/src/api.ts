const TOKEN_KEY = "cadre.relay.token";

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

/**
 * Whether a stored access token has expired, read from its own `exp` claim. The token is a JWT
 * this page cannot verify and does not need to: this only decides whether sending it is pointless.
 * A token that cannot be read counts as expired.
 */
export function tokenExpired(token: string, now: number = Date.now()): boolean {
  const payload = token.split(".")[1];
  if (!payload) return true;
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    return typeof exp !== "number" || exp * 1000 <= now;
  } catch {
    return true;
  }
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return fetch(path, { ...init, headers });
}

export type ApiFailure = {
  status: number;
  /** The relay's own `error` member, when the body was JSON and had one. */
  code: string;
  /** `Retry-After`, in seconds, when the relay sent one. */
  retryAfterSeconds: number | null;
};

/** The relay's error member, if the body is JSON and has one. Never throws. */
export async function failureOf(response: Response): Promise<ApiFailure> {
  let code = "";
  try {
    const body: unknown = await response.clone().json();
    if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
      code = body.error;
    }
  } catch {
    // A body that is not JSON is the normal shape of a proxy error page and of a 204. The status
    // is still the answer; there is no code to read.
  }
  const header = response.headers.get("Retry-After");
  // Whole seconds, which is what `cadre-api`'s limiter sends (`ratelimit.refuse`, rounded up and
  // never zero). An HTTP date would be legal and is not worth parsing: without a number the page
  // says "wait a moment" instead, which is still true.
  const parsed = header !== null && /^\d+$/.test(header) ? Number(header) : null;
  return { status: response.status, code, retryAfterSeconds: parsed };
}

/**
 * A refusal from the relay, carrying what a page needs to say something useful about it.
 *
 * The message is the relay's wire value (`"altcha required"`, `"unauthorized"`), kept for
 * programming-level inspection and for tests. **It is not something to show a user** -- see
 * api-errors.ts, which is the only thing permitted to turn one of these into a sentence.
 */
export class ApiError extends Error {
  readonly failure: ApiFailure;

  constructor(failure: ApiFailure) {
    super(failure.code || `request failed: ${failure.status}`);
    this.name = "ApiError";
    this.failure = failure;
  }
}

async function ok<T>(response: Response): Promise<T> {
  if (!response.ok) throw new ApiError(await failureOf(response));
  return (await response.json()) as T;
}

export async function loginEmail(input: { email: string; password: string }): Promise<{
  token: string;
  refreshToken: string;
  userId: string;
  displayName?: string;
}> {
  return ok(await apiFetch("/auth/login", { method: "POST", body: JSON.stringify(input) }));
}

export async function registerEmail(input: {
  email: string;
  password: string;
  displayName?: string;
  /** The solved proof of work. Absent against a relay that asks for none. */
  altcha?: string;
}): Promise<{ userId: string; emailVerificationRequired: boolean }> {
  return ok(await apiFetch("/auth/register", { method: "POST", body: JSON.stringify(input) }));
}

/**
 * Asks for an address-reclaim link (#880). The relay answers `{ ok: true }` whatever the address
 * holds, and mails a link only when an unconfirmed sign-up does -- so the answer says nothing.
 */
export async function requestReclaim(email: string): Promise<{ ok: true }> {
  return ok(await apiFetch("/auth/reclaim", { method: "POST", body: JSON.stringify({ email }) }));
}

/** Follows a reclaim link: replaces the unconfirmed sign-up with an account under this password. */
export async function confirmReclaim(input: {
  token: string;
  password: string;
  displayName: string;
}): Promise<{ ok: true }> {
  return ok(
    await apiFetch("/auth/reclaim/confirm", {
      method: "POST",
      body: JSON.stringify(input),
      // The body carries a password: a redirect would re-send it to wherever it points.
      redirect: "error",
    }),
  );
}

export async function approveDevice(userCode: string): Promise<{ ok: true }> {
  return ok(
    await apiFetch("/auth/device/approve", {
      method: "POST",
      body: JSON.stringify({ userCode }),
    }),
  );
}

/** Redeem a single-use or multi-use workspace invite code from the browser `/join` page (#999 §2). */
export async function consumeWorkspaceInvite(code: string): Promise<{
  workspaceId: string;
  name: string;
  role: string;
}> {
  return ok(
    await apiFetch("/invites/workspace/consume", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),
  );
}

export async function confirmClerkDeletion(): Promise<{ url: string }> {
  return ok(await apiFetch("/auth/clerk/confirm-deletion", { method: "POST", redirect: "error" }));
}

export async function verifyEmail(token: string): Promise<{ ok: true }> {
  return ok(await apiFetch(`/auth/verify?token=${encodeURIComponent(token)}`));
}

/** A workspace that blocks an account's deletion, as `DELETE /auth/account` names it. */
export type BlockingWorkspace = { id: string; name: string; reason: string };

/**
 * What asking the relay to delete the signed-in account can come to (#747). The route's refusals
 * are named outcomes -- each is something the person can act on -- and anything else is an
 * `ApiError`, which `describeFailure` turns into a sentence like every other page's.
 */
export type DeleteAccountOutcome =
  | { kind: "deleted" }
  | { kind: "password-required" }
  | { kind: "password-incorrect" }
  | { kind: "workspace-in-use"; workspaces: BlockingWorkspace[] }
  | { kind: "administrator" };

export async function deleteAccount(password: string): Promise<DeleteAccountOutcome> {
  const response = await apiFetch("/auth/account", {
    method: "DELETE",
    body: JSON.stringify({ password }),
    // The body carries the password: a redirect would re-send it to wherever it points.
    redirect: "error",
  });
  if (response.ok) return { kind: "deleted" };
  if (response.status === 403 || response.status === 409) {
    let body: { error?: unknown; workspaces?: unknown } = {};
    try {
      body = (await response.clone().json()) as typeof body;
    } catch {
      // Not JSON: fall through to the generic failure below.
    }
    if (body.error === "password required") return { kind: "password-required" };
    if (body.error === "password incorrect") return { kind: "password-incorrect" };
    if (body.error === "administrator accounts are deleted by an operator") return { kind: "administrator" };
    if (body.error === "workspace in use") {
      const workspaces = Array.isArray(body.workspaces)
        ? body.workspaces.filter(
            (w): w is BlockingWorkspace =>
              typeof w === "object" &&
              w !== null &&
              typeof (w as BlockingWorkspace).id === "string" &&
              typeof (w as BlockingWorkspace).name === "string",
          )
        : [];
      return { kind: "workspace-in-use", workspaces };
    }
  }
  throw new ApiError(await failureOf(response));
}

/**
 * `GET /auth/account/export` (#992 §5): everything the relay holds about the signed-in account, as
 * one JSON document. Returns the file's name and its bytes; saving it is the page's job. A refusal
 * (401 for an expired token, 429 for too many exports) is an `ApiError` like every other call.
 */
export async function fetchAccountExport(): Promise<{ filename: string; blob: Blob }> {
  const response = await apiFetch("/auth/account/export");
  if (!response.ok) throw new ApiError(await failureOf(response));
  const disposition = response.headers.get("Content-Disposition") ?? "";
  const named = /filename="([^"]+)"/.exec(disposition)?.[1];
  return { filename: named ?? "cadre-account-export.json", blob: await response.blob() };
}

/** Hands a blob to the browser as a download. */
export function saveBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Revoked on the next task: some browsers start the download asynchronously after click().
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

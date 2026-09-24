const TOKEN_KEY = "cadre.relay.token";

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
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

export async function approveDevice(userCode: string): Promise<{ ok: true }> {
  return ok(
    await apiFetch("/auth/device/approve", {
      method: "POST",
      body: JSON.stringify({ userCode }),
    }),
  );
}

export async function verifyEmail(token: string): Promise<{ ok: true }> {
  return ok(await apiFetch(`/auth/verify?token=${encodeURIComponent(token)}`));
}

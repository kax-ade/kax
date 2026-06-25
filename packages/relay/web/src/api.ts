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

export async function loginEmail(input: { email: string; password: string }): Promise<{
  token: string;
  refreshToken: string;
  userId: string;
  displayName?: string;
}> {
  const response = await apiFetch("/auth/login", { method: "POST", body: JSON.stringify(input) });
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error ?? "login failed");
  return response.json();
}

export async function registerEmail(input: {
  email: string;
  password: string;
  displayName?: string;
}): Promise<{ userId: string; emailVerificationRequired: boolean }> {
  const response = await apiFetch("/auth/register", { method: "POST", body: JSON.stringify(input) });
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error ?? "registration failed");
  return response.json();
}

export async function approveDevice(userCode: string): Promise<{ ok: true }> {
  const response = await apiFetch("/auth/device/approve", {
    method: "POST",
    body: JSON.stringify({ userCode }),
  });
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error ?? "approval failed");
  return response.json();
}

export async function verifyEmail(token: string): Promise<{ ok: true }> {
  const response = await apiFetch(`/auth/verify?token=${encodeURIComponent(token)}`);
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error ?? "verification failed");
  return response.json();
}

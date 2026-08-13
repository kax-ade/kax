import { AUTH_KEY_MAX_TTL_SECONDS, type AuthKeyInfo, type WorkspaceInfo, type WorkspaceRole } from "@cadre/protocol";

/**
 * Minting a machine enrollment credential (issue #16).
 *
 * Before this, adding a machine meant four hand-run `curl`s from `deploy/README.md` — register,
 * login, create workspace, mint auth key — with `jq` in the middle of them and a bearer secret
 * pasted into chat at the end. The first two of those are what `cadre login <relay-url>` already
 * does, so the whole sequence collapses to two REST calls made with the identity in `user.json`.
 *
 * The defaults here are the security posture, not convenience settings. An auth key is a bearer
 * secret that is handed over out of band, so the credential this mints is **single-use** and lives
 * for **one hour** unless the admin says otherwise, and the relay caps any lifetime at
 * {@link AUTH_KEY_MAX_TTL_SECONDS}. The old documented invocation was `maxUses: 0` (unlimited) with
 * a 30-day life; that is the exact shape of secret this issue exists to stop handing out.
 */

/** One hour. Long enough to paste into chat and be used, short enough that a stale paste is inert. */
export const DEFAULT_INVITE_TTL_SECONDS = 3600;

export interface RelaySession {
  relayUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}

const DURATION = /^(\d+)([smhd]?)$/;
const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400 };

/**
 * `--ttl` as seconds. Accepts a bare number of seconds or a `30m` / `2h` / `7d` suffix, because an
 * expiry an admin has to compute in seconds is an expiry they will set too long.
 */
export function parseTtlSeconds(raw: string): number {
  const match = DURATION.exec(raw.trim());
  if (!match) throw new Error(`--ttl must be a duration like 30m, 2h, 7d, or a number of seconds (got ${raw})`);
  const seconds = Number(match[1]) * UNIT_SECONDS[match[2] === "" ? "s" : match[2]!]!;
  if (seconds <= 0) throw new Error("--ttl must be greater than zero");
  if (seconds > AUTH_KEY_MAX_TTL_SECONDS) {
    // Refused here as well as at the relay so the answer names the bound instead of being a 400.
    throw new Error(`--ttl must not exceed ${AUTH_KEY_MAX_TTL_SECONDS}s (30d); an enrollment key is a bearer secret`);
  }
  return seconds;
}

async function relayJson<T>(
  session: RelaySession,
  method: string,
  path: string,
  body?: unknown,
  describeStatus?: (status: number) => string | undefined,
): Promise<T> {
  const fetchImpl = session.fetchImpl ?? fetch;
  const res = await fetchImpl(`${session.relayUrl.replace(/\/$/, "")}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${session.token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    const described = describeStatus?.(res.status);
    if (described !== undefined) throw new Error(described);
    const payload = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(`relay ${method} ${path} failed (${res.status}): ${payload.error ?? "unknown error"}`);
  }
  return (await res.json()) as T;
}

export async function listWorkspaces(session: RelaySession): Promise<WorkspaceInfo[]> {
  return await relayJson<WorkspaceInfo[]>(session, "GET", "/workspaces");
}

export async function createWorkspace(session: RelaySession, name: string): Promise<WorkspaceInfo> {
  return await relayJson<WorkspaceInfo>(session, "POST", "/workspaces", { name });
}

/** Roles that may mint an auth key — the same ladder `canManage` enforces on the relay. */
const MANAGING_ROLES: ReadonlySet<WorkspaceRole> = new Set<WorkspaceRole>(["owner", "admin"]);

/**
 * Which workspace this credential is for.
 *
 * With no `--workspace` the answer has to be unambiguous or refused: silently picking the first of
 * several would scope a credential to a workspace the admin did not name, and the scope is the only
 * thing limiting what the credential can enrol into.
 */
export function selectWorkspace(workspaces: WorkspaceInfo[], requested?: string): WorkspaceInfo {
  const describe = (rows: WorkspaceInfo[]) => rows.map((w) => `  ${w.workspaceId}  ${w.name}  (${w.role})`).join("\n");
  if (requested !== undefined) {
    const byId = workspaces.find((w) => w.workspaceId === requested);
    if (byId) return byId;
    const byName = workspaces.filter((w) => w.name === requested);
    if (byName.length === 1) return byName[0]!;
    if (byName.length > 1) {
      throw new Error(`${byName.length} workspaces are named "${requested}"; pass --workspace <id>:\n${describe(byName)}`);
    }
    throw new Error(
      workspaces.length === 0
        ? `no workspace matches "${requested}" — you are not a member of any workspace on this relay`
        : `no workspace matches "${requested}". Yours:\n${describe(workspaces)}`,
    );
  }

  const manageable = workspaces.filter((w) => MANAGING_ROLES.has(w.role));
  if (manageable.length === 1) return manageable[0]!;
  if (manageable.length === 0) {
    throw new Error(
      workspaces.length === 0
        ? "no workspace on this relay yet — create one with `cadre workspaces create <name>`"
        : `you are a member of ${workspaces.length} workspace(s) but own or administer none, so you cannot mint an enrollment key. Ask an owner.`,
    );
  }
  throw new Error(`you manage ${manageable.length} workspaces; pass --workspace <id|name>:\n${describe(manageable)}`);
}

export interface MintedAuthKey {
  authKey: string;
  info: AuthKeyInfo;
  workspace: WorkspaceInfo;
}

export interface MintOptions {
  workspace?: string;
  role: WorkspaceRole;
  uses: number;
  ttlSeconds: number;
  name: string;
}

/**
 * Ids go through `encodeURIComponent` before they reach a path. They come from a relay response or,
 * for a key id, straight off the command line, and a value containing `/`, `?` or `#` would silently
 * address a different route than the one intended.
 */
const seg = (value: string): string => encodeURIComponent(value);

export async function mintAuthKey(session: RelaySession, options: MintOptions): Promise<MintedAuthKey> {
  const workspace = selectWorkspace(await listWorkspaces(session), options.workspace);
  const minted = await relayJson<{ authKey: string; info: AuthKeyInfo }>(
    session,
    "POST",
    `/workspaces/${seg(workspace.workspaceId)}/auth-keys`,
    { name: options.name, role: options.role, maxUses: options.uses, ttlSeconds: options.ttlSeconds },
    // The relay answers a uniform 401 for "not a manager" as well as for "no token", and this call
    // always carries a token, so the second reading is the actionable one.
    (status) => status === 401
      ? `not allowed to mint an enrollment key for workspace ${workspace.name} (${workspace.workspaceId}): `
        + "minting needs the owner or admin role there, and you have "
        + `${workspace.role}. Ask an owner of that workspace.`
      : undefined,
  );
  return { ...minted, workspace };
}

export async function listAuthKeys(session: RelaySession, workspaceId: string): Promise<AuthKeyInfo[]> {
  return await relayJson<AuthKeyInfo[]>(session, "GET", `/workspaces/${seg(workspaceId)}/auth-keys`);
}

export async function revokeAuthKey(session: RelaySession, workspaceId: string, keyId: string): Promise<void> {
  await relayJson<{ ok: true }>(
    session,
    "DELETE",
    `/workspaces/${seg(workspaceId)}/auth-keys/${seg(keyId)}`,
    undefined,
    (status) => status === 401
      ? `cannot revoke ${keyId}: no such key in workspace ${workspaceId}, or you do not manage that workspace`
      : undefined,
  );
}

/** How an auth key reads once it has been spent, expired or revoked — for `cadre invite list`. */
export function describeAuthKeyState(info: AuthKeyInfo, now = Date.now()): string {
  if (info.revokedAt !== null) return "revoked";
  if (Date.parse(info.expiresAt) <= now) return "expired";
  if (info.maxUses !== 0 && info.uses >= info.maxUses) return "spent";
  return "live";
}

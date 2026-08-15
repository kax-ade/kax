import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { EventEmitter } from "node:events";
import {
  AUTH_KEY_MAX_TTL_SECONDS,
  AuthKeyCreateRequest,
  AuthChallengeRequest,
  AuthVerifyRequest,
  CheckoutCreateRequest,
  DeviceAuthApproveRequest,
  DeviceAuthPollRequest,
  DeviceAuthStartRequest,
  DeviceRegisterRequest,
  EnrollMachineWithKeyRequest,
  InviteCreateRequest,
  KeyGrant,
  LoginRequest,
  LogoutRequest,
  OrgProjectCreateRequest,
  OrgProjectMemberRequest,
  RegisterRequest,
  RecoveryProvisionRequest,
  RecoveryWrapPostRequest,
  RefreshRequest,
  ShareCreateRequest,
  WorkspaceCreateRequest,
  WorkspaceInviteConsumeRequest,
  WorkspaceInviteRequest,
  WorkspaceMemberRequest,
  WorkspaceUpdateRequest,
  type IceServer,
  type IceServersResponse,
  type AuthKeyInfo,
  type MachineShareInfo,
  type MachineShareRevoked,
  type OrgEvent,
  type OrgProjectInfo,
  type OrgTree,
  type WorkspaceInfo,
  type WorkspaceInviteResponse,
  type WorkspaceMemberInfo,
} from "@cadre/protocol";
import Fastify, { type FastifyInstance } from "fastify";
import type { Principal, RelayAuth } from "./auth.js";
import { toMachineInfo, type MachineAdvertisements } from "./advertisements.js";
import { readBearerPrincipal, readUserPrincipal, sendUnauthorized } from "./app-helpers.js";
import { registerArchiveRoutes } from "./archive/routes.js";
import type { ArchiveStorage } from "./archive/s3.js";
import { generateAuthKey, hashAuthKey } from "./auth-key-token.js";
import type { EmailTransport } from "./email.js";
import { canManage, canRead, canWrite, computeMachineShares, effectiveRole, toDaemonShareRole } from "./effective-role.js";
import { createHealthReporter, type HealthProbes } from "./health.js";
import { buildLoggerOptions, generateRequestId, LOG_LEVEL_ENV, resolveLogLevel, type LogLevel } from "./logging.js";
import { hashPassword, verifyPassword } from "./password.js";
import { registerOrgRecoveryRoutes } from "./org-recovery.routes.js";
import { registerRecoveryShareRoutes } from "./recovery.routes.js";
import { isRedeemableRole } from "./store.js";
import { isWriterGenerationRefusal } from "./writer-generation.js";
import type { AuthKeyRow, DeviceKind, DeviceRow, MachineRow, RelayStore, WorkspaceInviteRow, WorkspaceMemberRow, WorkspaceProjectCheckoutRow, WorkspaceProjectMemberRow, WorkspaceProjectRow, WorkspaceRole, WorkspaceRow } from "./store.js";
import type { PresenceTracker } from "./presence.js";
import { turnCredential } from "./turn.js";

export interface AppDeps {
  presence: PresenceTracker;
  store: RelayStore;
  email?: EmailTransport;
  requireEmailVerification?: boolean;
  accessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  webBaseUrl?: string;
  /** 3R/T5: app emits "share" and "session.fork" here; the live layer forwards to the machine uplink. */
  shareEvents?: EventEmitter;
  /** U6: app emits org tree invalidation events here; the live layer forwards to user rooms. */
  orgEvents?: EventEmitter;
  auth: RelayAuth;
  /** machineIds currently connected via the live layer (Task 5 maintains it). */
  online: Set<string>;
  /**
   * machineId -> what its uplink advertised, maintained by the live layer. Carries the
   * `(vendor, mode)` pairs as well as the vendor list, so `GET /machines` can answer "can that
   * machine run a terminal?" for a client that is only ever going to see this relay's copy.
   */
  advertisements: MachineAdvertisements;
  bootstrapAdminPublicKey?: string;
  inviteTtlMs: number;
  /** 4a: ICE/TURN config for GET /ice-servers. Absent or partial -> STUN-only / empty. */
  iceConfig?: {
    stunUrl?: string;
    turnUrl?: string;
    turnTlsUrl?: string;
    turnSecret?: string;
    turnTtlSeconds?: number;
  };
  archive?: ArchiveStorage;
  /**
   * Directory holding the built browser bundle (`@cadre/relay-web`). Ignored unless it
   * exists and is a directory - see {@link resolveWebRoot}.
   */
  webRoot?: string;
  /**
   * Whether `X-Forwarded-For` may be believed, and how far (issue #5). Defaults to
   * `false`. Set it only when a proxy is the sole way in - it decides what `request.ip`
   * is, which is the rate limiter's key and the address in every request log record.
   */
  trustProxy?: boolean | number | string[];
  /**
   * Pino level for request logging. Defaults to `RELAY_LOG_LEVEL`, then `info` - the
   * relay is a server, and a server that logs nothing cannot be debugged in the field.
   */
  logLevel?: LogLevel;
  /** Test seam: where log records go. Defaults to stdout. */
  logStream?: NodeJS.WritableStream;
  /**
   * Dependency probes behind `GET /health`. Omitted probes report `disabled` rather than
   * `up`: a relay with no Redis configured is a supported deployment, and claiming a
   * dependency is healthy when nothing was asked is the one answer a health route must
   * never give. See {@link HealthProbes} for the liveness-vs-readiness argument.
   */
  health?: HealthProbes;
}

/**
 * The browser bundle is optional: an image can ship API-only, and `WEB_ROOT` has a
 * non-empty default, so a truthiness check is not enough to tell "no UI configured"
 * from "UI configured but absent". @fastify/static throws outright when its root is a
 * file or a relative path, and only warns - into a logger this app disables - when the
 * root is missing, which left the relay silently answering 404 for `/` and `/device`.
 *
 * Returns an absolute path, and only when it is a directory we can actually serve, so
 * the caller can skip registering the static routes and say so.
 */
export function resolveWebRoot(webRoot: string | undefined): string | undefined {
  if (!webRoot) return undefined;
  const absolute = resolve(webRoot); // @fastify/static rejects a relative root outright
  try {
    return statSync(absolute).isDirectory() ? absolute : undefined;
  } catch {
    return undefined; // missing, unreadable - either way there is nothing to serve
  }
}

const BAD_REQUEST = { error: "bad request" } as const;
const ALREADY_PROVISIONED = { error: "recovery already provisioned" } as const;
const DEVICE_KEY_IN_USE = { error: "device key in use" } as const;
const EMAIL_ALREADY_REGISTERED = { error: "email already registered" } as const;
const EMAIL_NOT_VERIFIED = { error: "email not verified" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const INVALID_INVITE = { error: "invalid invite" } as const;
const INVALID_AUTH_KEY = { error: "invalid auth key" } as const;
const INVALID_OR_EXPIRED_TOKEN = { error: "invalid or expired token" } as const;
const INVALID_REQUEST = { error: "invalid request" } as const;
const KEY_ALREADY_ENROLLED = { error: "key already enrolled" } as const;
const NOT_FOUND = { error: "not found" } as const;
const USER_INVITES_REPLACED = { error: "user invites have been replaced by open signup" } as const;
const MACHINE_INVITES_REPLACED = { error: "machine invites have been replaced by auth keys" } as const;
const MACHINE_NOT_IN_WORKSPACE = { error: "machine not in this workspace" } as const;
const USER_NOT_IN_WORKSPACE = { error: "user not in this workspace" } as const;
const WORKSPACE_HAS_MACHINES = { error: "workspace has machines" } as const;
const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const DEVICE_AUTH_TTL_MS = 600_000;
const DEVICE_AUTH_INTERVAL_SECONDS = 5;
const DEVICE_AUTH_USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 2_592_000;

function hashBearerToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("base64url");
}

function generateDeviceAuthUserCode(): string {
  const bytes = randomBytes(8);
  let code = "";
  for (const byte of bytes) {
    code += DEVICE_AUTH_USER_CODE_ALPHABET[byte % DEVICE_AUTH_USER_CODE_ALPHABET.length]!;
  }
  return code;
}

function toDeviceInfo(device: DeviceRow) {
  return {
    deviceId: device.id,
    publicKey: device.publicKey,
    kind: device.kind,
    name: device.name,
    createdAt: new Date(device.createdAt).toISOString(),
    lastSeenAt: new Date(device.lastSeenAt).toISOString(),
    revokedAt: device.revokedAt !== undefined ? new Date(device.revokedAt).toISOString() : null,
  };
}

function toWorkspaceInfo(workspace: WorkspaceRow, role: WorkspaceRole): WorkspaceInfo {
  return {
    workspaceId: workspace.id,
    name: workspace.name,
    createdAt: new Date(workspace.createdAt).toISOString(),
    role,
  };
}

function toWorkspaceMemberInfo(member: WorkspaceMemberRow, displayName: string): WorkspaceMemberInfo {
  return {
    userId: member.userId,
    displayName,
    role: member.role,
    createdAt: new Date(member.createdAt).toISOString(),
  };
}

function toOrgProjectInfo(project: WorkspaceProjectRow): OrgProjectInfo {
  return {
    projectId: project.id,
    workspaceId: project.workspaceId,
    name: project.name,
    createdAt: new Date(project.createdAt).toISOString(),
  };
}

function toOrgCheckoutInfo(checkout: WorkspaceProjectCheckoutRow) {
  return {
    checkoutId: checkout.id,
    projectId: checkout.projectId,
    machineId: checkout.machineId,
    path: checkout.path,
    daemonProjectId: checkout.daemonProjectId ?? null,
    createdAt: new Date(checkout.createdAt).toISOString(),
  };
}

function toProjectMemberInfo(member: WorkspaceProjectMemberRow, displayName: string): WorkspaceMemberInfo {
  return {
    userId: member.userId,
    displayName,
    role: member.role,
    createdAt: new Date(0).toISOString(),
  };
}

function toWorkspaceInviteResponse(invite: WorkspaceInviteRow): WorkspaceInviteResponse {
  return {
    code: invite.code,
    workspaceId: invite.workspaceId,
    role: invite.role,
    expiresAt: new Date(invite.expiresAt).toISOString(),
  };
}

function toAuthKeyInfo(authKey: AuthKeyRow): AuthKeyInfo {
  return {
    id: authKey.id,
    workspaceId: authKey.workspaceId,
    role: authKey.role,
    name: authKey.name,
    maxUses: authKey.maxUses,
    uses: authKey.uses,
    createdByUserId: authKey.createdByUserId,
    expiresAt: new Date(authKey.expiresAt).toISOString(),
    revokedAt: authKey.revokedAt !== undefined ? new Date(authKey.revokedAt).toISOString() : null,
    createdAt: new Date(authKey.createdAt).toISOString(),
  };
}

/**
 * Whether a user may hold a project-member row in this workspace at all (issue #102).
 *
 * A project member has to be a workspace member first. `POST /workspaces/:id/members` refuses a
 * target that is not in the enclosing scope's directory; a project's enclosing scope is its
 * workspace, and the rest of the system already reads it that way - `effectiveRole` treats a
 * project row as an *override* of a workspace role, `GET /org` and `GET /workspaces` are built
 * from workspace memberships alone, and `GET /workspaces/:id/members` never lists project-only
 * rows. Without this, a manager could hand any user off `GET /users` read and write access to a
 * project while that user stayed invisible in every workspace-level view of who holds it.
 *
 * The invariant is kept at the other end too: `removeWorkspaceMember` drops the leaving user's
 * project rows in that workspace, so it cannot be reached by leaving rather than by joining.
 */
async function isWorkspaceMember(store: RelayStore, workspaceId: string, userId: string): Promise<boolean> {
  return (await store.findWorkspaceMember(workspaceId, userId)) !== null;
}

async function canManageProject(store: RelayStore, userId: string, projectId: string, workspaceId: string): Promise<boolean> {
  const workspaceRole = await effectiveRole(store, userId, { workspaceId });
  if (canManage(workspaceRole)) {
    return true;
  }

  const projectMember = await store.findProjectMember(projectId, userId);
  return canManage(projectMember?.role ?? null);
}

async function workspaceMemberUserIds(store: RelayStore, workspaceId: string): Promise<string[]> {
  return (await store.listWorkspaceMembers(workspaceId)).map((member) => member.userId);
}

function emitOrg(deps: AppDeps, event: OrgEvent, userIds: string[]): void {
  deps.orgEvents?.emit("org", { event, userIds });
}

/**
 * Tell one machine's daemon what a user's role there is **now**, after a change that can only take
 * access away (issue #103).
 *
 * Not a bare revocation, because losing one grant is not losing all of them: leaving a workspace
 * leaves an explicit `Share` row standing, and dropping a `Share` leaves workspace membership
 * standing. `effectiveRole` is the same ladder `computeMachineShares` walks, so what the daemon is
 * told here is exactly what its next reconnect would tell it — which is what keeps the live signal
 * and the reconciliation from disagreeing.
 *
 * The machine's owner is skipped entirely. The daemon seeds its owner as a grantee from
 * `GET /machines/:id/owner`, not from a share, so a revocation naming them would be a message the
 * daemon must refuse anyway — and one it would be dangerous to honour.
 *
 * A grant needs a `publicKey` to seal keys to and is skipped without one, matching the add/patch
 * fan-out; a **revocation needs nothing**, so it is unconditional. That asymmetry is deliberate: a
 * user who cannot be granted anything can still be holding a role the daemon was told earlier.
 */
async function emitDerivedMachineRole(deps: AppDeps, machine: MachineRow, userId: string): Promise<void> {
  if (machine.ownerUserId === userId) return;
  const role = await effectiveRole(deps.store, userId, { machineId: machine.id });
  if (role !== null) {
    const user = await deps.store.findUserById(userId);
    if (user?.publicKey) {
      deps.shareEvents?.emit("share", {
        machineId: machine.id,
        userId,
        role: toDaemonShareRole(role),
        publicKey: user.publicKey,
        displayName: user.displayName,
      } satisfies MachineShareInfo);
      return;
    }
  }
  deps.shareEvents?.emit("share.revoked", { machineId: machine.id, userId } satisfies MachineShareRevoked);
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const resolved = resolveLogLevel(deps.logLevel ?? process.env[LOG_LEVEL_ENV]);
  const app = Fastify({
    logger: buildLoggerOptions({ level: resolved.level, stream: deps.logStream }),
    // Fastify's `requestIdHeader` adopts the inbound header without validating it.
    // `generateRequestId` does the same job with a length/charset check, so ids are
    // always safe to put in a log line and in the `x-request-id` response header.
    requestIdHeader: false,
    genReqId: generateRequestId,
    // Off unless a deployment says otherwise. It is what makes `request.ip` the address
    // in X-Forwarded-For rather than the socket's peer, so behind the compose stack's
    // TLS terminator it is the difference between a per-client rate limit and one
    // 100/minute bucket shared by everyone; in front of no proxy at all it would be a
    // way for any caller to name its own rate-limit key. See config.ts.
    trustProxy: deps.trustProxy ?? false,
  });
  if (resolved.rejected !== undefined) {
    app.log.warn(`${LOG_LEVEL_ENV}="${resolved.rejected}" is not a pino level; using "${resolved.level}"`);
  }

  // Echoed on every reply - errors, 404s and static files included - so a user hitting a
  // problem can quote one string that pins down their request in the relay's log.
  app.addHook("onRequest", async (request, reply) => {
    void reply.header("x-request-id", request.id);
  });

  /**
   * The one error this relay answers itself: it is no longer the writer of the identity tables
   * (architecture §10.1). Everything else falls through to Fastify's default handler, which is
   * what re-sending the error inside a custom handler does.
   *
   * # Why 503 and not the 409 the archive lease refusal uses
   *
   * `archive/routes.ts` answers `identity_fenced` with 409, and that is the right code *there*:
   * the party being refused is the caller, which presented a superseded lease, so the conflict
   * really is between the request and the state. Here the party being refused is **this
   * server**. The client's request is impeccable; the deployment moved out from under it.
   *
   * So the precedent does not transfer, and each candidate says something false:
   *
   *   - **409** blames the request, and would send a daemon into "fix your lease" logic it has
   *     no lease for.
   *   - **500** claims something broke. Nothing did; the fence worked.
   *   - **501**, which is what `cadre-api` answers a refusal with, is right for *it* — a
   *     pre-cutover `cadre-api` must be byte-identical to one that serves no writes, so a prober
   *     cannot map which service holds which table group. The relay's situation is the mirror
   *     image: after a cutover there is nothing left to hide, and "not implemented" would be a
   *     lie about a route this server has served for years.
   *   - **503** is the honest one. The correct client action is to retry, and a retry is what
   *     succeeds: routing sends it to `cadre-api`, which by then holds the generation. The
   *     window in which this can be seen at all is exactly the overlap between the bump and the
   *     route change, which is what makes `Retry-After: 1` a real promise rather than a shrug.
   *
   * `code` follows the archive routes' convention, so a client that already switches on `code`
   * has one more case rather than a new shape.
   */
  app.setErrorHandler((error, request, reply) => {
    if (isWriterGenerationRefusal(error)) {
      // Warned, not logged at info: on a correctly sequenced cutover this appears for seconds
      // and then never again, and if it persists somebody flipped the generation without
      // flipping the route.
      request.log.warn(
        `[relay] writer generation refused: this relay no longer holds the identity table group, ` +
          `so ${request.method} ${request.url} was refused before anything was written. ${error.detail}`,
      );
      return reply
        .code(503)
        .header("retry-after", "1")
        .send({ error: "not the writer for these tables", code: "writer_generation_fenced" });
    }
    // Re-sending the error hands it to Fastify's default handler, which is what every other
    // route got before this hook existed.
    return reply.send(error);
  });

  const email: EmailTransport = deps.email ?? { send: async () => undefined };
  const requireEmailVerification = deps.requireEmailVerification ?? false;
  const refreshTokenTtlSeconds = deps.refreshTokenTtlSeconds ?? DEFAULT_REFRESH_TOKEN_TTL_SECONDS;
  const webBaseUrl = deps.webBaseUrl ?? "http://localhost";

  await app.register(rateLimit, { max: 100, timeWindow: "1 minute" });

  if (deps.bootstrapAdminPublicKey) {
    /**
     * §10.1: the one identity write on the **boot path**, and therefore the one whose refusal
     * used to be fatal.
     *
     * `bootstrapAdmin` writes `User` and `Device`, so after a cutover the generation row refuses
     * it — and an unhandled rejection here does not fail a request, it fails `buildApp`, which
     * fails `server.ts`, which is a relay that will not start. Every deployment reaches that
     * state, because `CADRE_BOOTSTRAP_ADMIN_PUBKEY` stays set: a bump is an UPDATE an operator
     * runs, not an env file anybody edits. So the reward for performing a supported cutover was
     * the whole connection plane going down over a table this process had just been told it no
     * longer owns — sessions, forwarding, presence, all of it, for a seed.
     *
     * Tolerating the refusal costs nothing that was on offer. There are exactly two states the
     * relay can be in when it is fenced, and neither one wants this process dead:
     *
     *   - the admin already exists, so the write would have been a no-op (`userCount !== 0`);
     *   - the admin does not exist, and `cadre-api` is the service that holds the generation and
     *     may create it — see `accounts.Session.BootstrapAdmin`, which reads the same variable.
     *
     * What is deliberately **not** tolerated, and the distinction is the whole of the safety
     * argument:
     *
     *   - {@link WriterGenerationUnreadable} — the row is there and this role may not read it.
     *     "Cannot check" is a missing grant, i.e. a misconfiguration, in the same family as
     *     `misconfiguredSchemaProblem`, which `server.ts` already exits the process over. It is
     *     not the designed post-bump state and must not be logged as though it were.
     *   - anything else — a dead connection, a constraint violation, a bug. A relay that cannot
     *     complete its boot writes for an unknown reason should still refuse to start.
     *
     * `warn`, matching the level the route-level refusal uses in the error handler above: this
     * is expected after a cutover, and it is not nothing. The verdict and both sides of the
     * comparison ride along in `detail`, which is what makes "who is supposed to have seeded the
     * admin" answerable from one line.
     */
    try {
      await deps.store.bootstrapAdmin(deps.bootstrapAdminPublicKey, "admin");
    } catch (error) {
      if (!isWriterGenerationRefusal(error)) throw error;
      app.log.warn(
        `[relay] bootstrap admin skipped: this relay no longer holds the identity table group, so ` +
          `CADRE_BOOTSTRAP_ADMIN_PUBKEY seeded nothing and the relay is starting anyway. The admin ` +
          `either already exists or belongs to cadre-api, which holds the generation. ${error.detail}`,
      );
    }
  }

  /**
   * Unauthenticated on purpose - a container healthcheck has no token to present - and
   * always 200 while this process can reply at all. `health.ts` carries the reasoning for
   * liveness over readiness and for the body being an allowlist of statuses.
   *
   * `rateLimit: false` because the global limiter above would otherwise answer 429 once a
   * key crosses 100 requests a minute, and a 429 is not "this relay is alive" - a monitor
   * or an orchestrator reading only the status code would declare a perfectly healthy
   * process dead, which is the exact failure this route exists to prevent. The cost of
   * exempting it is that the endpoint is unmetered, which is why the probes behind it are
   * cached and single-flighted (see DEFAULT_CACHE_TTL_MS): the work an anonymous flood
   * can induce is one round trip per dependency per second, not one per request.
   *
   * `logLevel: "warn"` silences the per-request lines: a 10s healthcheck interval is
   * ~17k log records a day, which would bury the request log PR #28 added under the one
   * caller nobody is ever debugging. Errors and warnings still come through.
   */
  const reportHealth = createHealthReporter(deps.health);
  app.get("/health", { logLevel: "warn", config: { rateLimit: false } }, async () => await reportHealth());

  app.post("/auth/register", async (request, reply) => {
    const parsed = RegisterRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const existing = await deps.store.findUserByEmail(parsed.data.email);
    if (existing !== null) {
      return reply.code(409).send(EMAIL_ALREADY_REGISTERED);
    }

    const now = Date.now();
    const passwordHash = await hashPassword(parsed.data.password);
    const user = await deps.store.createUserWithPassword({
      email: parsed.data.email,
      passwordHash,
      displayName: parsed.data.displayName,
      emailVerifiedAt: requireEmailVerification ? undefined : now,
    });

    if (requireEmailVerification) {
      const rawToken = randomBytes(32).toString("base64url");
      const tokenHash = hashBearerToken(rawToken);
      await deps.store.createEmailVerification({
        tokenHash,
        userId: user.id,
        expiresAt: now + EMAIL_VERIFICATION_TTL_MS,
      });
      await email.send({
        to: parsed.data.email,
        subject: "Verify your email",
        text: `${webBaseUrl}/auth/verify?token=${rawToken}`,
      });
    }

    return { userId: user.id, emailVerificationRequired: requireEmailVerification };
  });

  app.post("/auth/login", async (request, reply) => {
    const parsed = LoginRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const user = await deps.store.findUserByEmail(parsed.data.email);
    if (user === null || user.passwordHash === undefined || !(await verifyPassword(user.passwordHash, parsed.data.password))) {
      return sendUnauthorized(reply);
    }

    if (requireEmailVerification && !user.emailVerifiedAt) {
      return reply.code(403).send(EMAIL_NOT_VERIFIED);
    }

    const now = Date.now();
    const refreshToken = randomBytes(32).toString("base64url");
    await deps.store.createRefreshToken({
      tokenHash: hashBearerToken(refreshToken),
      userId: user.id,
      expiresAt: now + refreshTokenTtlSeconds * 1000,
    });

    return {
      token: await deps.auth.issueToken({ kind: "user", id: user.id }),
      refreshToken,
      userId: user.id,
      displayName: user.displayName,
    };
  });

  app.post("/auth/refresh", async (request, reply) => {
    const parsed = RefreshRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const now = Date.now();
    const oldHash = hashBearerToken(parsed.data.refreshToken);
    const existing = await deps.store.findRefreshToken(oldHash);
    if (existing === null || existing.revokedAt !== undefined || existing.expiresAt <= now) {
      return sendUnauthorized(reply);
    }

    // The read above is only a fast reject. Redemption is the revoke itself:
    // it claims the token atomically and answers null when someone else already
    // claimed it, so a replayed token cannot mint a second pair.
    const revoked = await deps.store.revokeRefreshToken(oldHash, now);
    if (revoked === null) {
      return sendUnauthorized(reply);
    }

    // Everything below derives from the row we actually claimed, not the row we
    // merely read.
    const newRefreshToken = randomBytes(32).toString("base64url");
    await deps.store.createRefreshToken({
      tokenHash: hashBearerToken(newRefreshToken),
      userId: revoked.userId,
      deviceId: revoked.deviceId,
      expiresAt: now + refreshTokenTtlSeconds * 1000,
    });

    return {
      token: await deps.auth.issueToken({ kind: "user", id: revoked.userId }),
      refreshToken: newRefreshToken,
    };
  });

  app.post("/auth/logout", async (request, reply) => {
    const parsed = LogoutRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    await deps.store.revokeRefreshToken(hashBearerToken(parsed.data.refreshToken), Date.now());
    return { ok: true };
  });

  app.post("/auth/device/start", async (request, reply) => {
    const parsed = DeviceAuthStartRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const deviceCode = randomBytes(32).toString("base64url");
    const deviceCodeHash = hashBearerToken(deviceCode);
    const userCode = generateDeviceAuthUserCode();
    const expiresAt = Date.now() + DEVICE_AUTH_TTL_MS;
    await deps.store.createDeviceAuthRequest({
      deviceCodeHash,
      userCode,
      deviceKind: parsed.data.deviceKind,
      ...(parsed.data.devicePublicKey !== undefined ? { devicePublicKey: parsed.data.devicePublicKey } : {}),
      expiresAt,
    });

    return {
      deviceCode,
      userCode,
      verificationUrl: `${webBaseUrl}/device?user_code=${userCode}`,
      interval: DEVICE_AUTH_INTERVAL_SECONDS,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  });

  app.post("/auth/device/poll", async (request, reply) => {
    const parsed = DeviceAuthPollRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const now = Date.now();
    const row = await deps.store.findDeviceAuthRequestByCodeHash(hashBearerToken(parsed.data.deviceCode));
    if (row === null || row.expiresAt <= now) {
      return { status: "expired" };
    }
    if (row.status === "denied") {
      return { status: "denied" };
    }
    if (row.status === "approved") {
      const consumed = await deps.store.consumeDeviceAuthRequest(row.id, now);
      if (consumed === null || consumed.userId === undefined) {
        return { status: "expired" };
      }

      let deviceId: string | undefined;
      if (consumed.devicePublicKey !== undefined) {
        const existing = await deps.store.findDeviceByPublicKey(consumed.devicePublicKey);
        if (existing !== null && existing.userId === consumed.userId) {
          deviceId = existing.id;
        } else {
          const device = await deps.store.createDevice({
            userId: consumed.userId,
            publicKey: consumed.devicePublicKey,
            kind: consumed.deviceKind as DeviceKind,
            name: "device",
          });
          deviceId = device.id;
        }
      }

      const refreshToken = randomBytes(32).toString("base64url");
      await deps.store.createRefreshToken({
        tokenHash: hashBearerToken(refreshToken),
        userId: consumed.userId,
        deviceId,
        expiresAt: now + refreshTokenTtlSeconds * 1000,
      });

      return {
        status: "ok",
        token: await deps.auth.issueToken({ kind: "user", id: consumed.userId }),
        refreshToken,
        userId: consumed.userId,
        ...(deviceId !== undefined ? { deviceId } : {}),
      };
    }

    return { status: "authorization_pending" };
  });

  app.post("/auth/device/approve", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const parsed = DeviceAuthApproveRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const now = Date.now();
    const row = await deps.store.findDeviceAuthRequestByUserCode(parsed.data.userCode);
    if (row === null || row.expiresAt <= now || row.status !== "pending") {
      return reply.code(400).send(INVALID_REQUEST);
    }

    const approved = await deps.store.approveDeviceAuthRequest(row.id, principal.id, now);
    if (approved === null) {
      return reply.code(400).send(INVALID_REQUEST);
    }

    return { ok: true };
  });

  app.post("/auth/devices", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (principal === null || principal.kind !== "user") {
      return sendUnauthorized(reply);
    }

    const parsed = DeviceRegisterRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const existing = await deps.store.findDeviceByPublicKey(parsed.data.publicKey);
    if (existing !== null) {
      if (existing.userId !== principal.id) {
        return reply.code(409).send(DEVICE_KEY_IN_USE);
      }
      return toDeviceInfo(existing);
    }

    const device = await deps.store.createDevice({
      userId: principal.id,
      publicKey: parsed.data.publicKey,
      kind: parsed.data.kind,
      name: parsed.data.name,
    });
    return toDeviceInfo(device);
  });

  app.get("/auth/devices", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (principal === null || principal.kind !== "user") {
      return sendUnauthorized(reply);
    }

    return (await deps.store.listDevices(principal.id)).map(toDeviceInfo);
  });

  app.delete("/auth/devices/:id", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (principal === null || principal.kind !== "user") {
      return sendUnauthorized(reply);
    }

    const { id } = request.params as { id: string };
    const device = (await deps.store.listDevices(principal.id)).find((row) => row.id === id);
    if (!device) {
      return sendUnauthorized(reply);
    }

    await deps.store.revokeDevice(id, Date.now());
    return { ok: true };
  });

  app.post("/auth/recovery/provision", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const parsed = RecoveryProvisionRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);

    if ((await deps.store.getUserRecoveryKey(principal.id)) !== null) {
      return reply.code(409).send(ALREADY_PROVISIONED);
    }
    const ownDevices = new Set((await deps.store.listDevices(principal.id)).map((d) => d.id));
    await deps.store.setUserRecoveryKey({
      userId: principal.id,
      recoveryPublicKey: parsed.data.recoveryPublicKey,
      recoveryCodeWrap: parsed.data.recoveryCodeWrap,
    });
    for (const w of parsed.data.deviceWraps) {
      if (!ownDevices.has(w.deviceId)) continue; // only wrap own devices
      await deps.store.upsertUserRecoveryWrap({ userId: principal.id, ...w });
    }
    return { ok: true };
  });

  app.get("/auth/recovery/status", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const key = await deps.store.getUserRecoveryKey(principal.id);
    const devices = (await deps.store.listDevices(principal.id)).filter((d) => d.revokedAt === undefined);
    const wraps = new Set((await deps.store.listUserRecoveryWraps(principal.id)).map((w) => w.deviceId));
    return {
      provisioned: key !== null,
      recoveryPublicKey: key?.recoveryPublicKey ?? null,
      devicesMissingWrap: key === null ? [] : devices.filter((d) => !wraps.has(d.id)).map((d) => d.id),
    };
  });

  app.get("/auth/recovery/wrap/:deviceId", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { deviceId } = request.params as { deviceId: string };
    const key = await deps.store.getUserRecoveryKey(principal.id);
    const wrap = await deps.store.findUserRecoveryWrap(principal.id, deviceId);
    if (key === null || wrap === null) return reply.code(404).send(NOT_FOUND);
    return { recoveryPublicKey: key.recoveryPublicKey, boxed: wrap.boxed, nonce: wrap.nonce, senderPublicKey: wrap.senderPublicKey };
  });

  app.post("/auth/recovery/wrap", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const parsed = RecoveryWrapPostRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const ownDevices = new Set((await deps.store.listDevices(principal.id)).map((d) => d.id));
    if (!ownDevices.has(parsed.data.deviceId)) return reply.code(400).send(BAD_REQUEST);
    await deps.store.upsertUserRecoveryWrap({ userId: principal.id, ...parsed.data });
    return { ok: true };
  });

  app.get("/auth/recovery/code-wrap", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const key = await deps.store.getUserRecoveryKey(principal.id);
    if (key === null) return reply.code(404).send(NOT_FOUND);
    return key;
  });

  await registerRecoveryShareRoutes(app, { store: deps.store, auth: deps.auth });
  await registerOrgRecoveryRoutes(app, { store: deps.store, auth: deps.auth });
  await registerArchiveRoutes(app, { store: deps.store, auth: deps.auth, archive: deps.archive, shareEvents: deps.shareEvents });

  app.post("/auth/challenge", async (request, reply) => {
    const parsed = AuthChallengeRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    return deps.auth.createChallenge(parsed.data.publicKey);
  });

  app.post("/auth/verify", async (request, reply) => {
    const parsed = AuthVerifyRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const publicKey = await deps.auth.verifyChallenge(parsed.data.challengeId, parsed.data.signature);
    if (publicKey === null) {
      return sendUnauthorized(reply);
    }

    const user = await deps.store.findUserByPublicKey(publicKey);
    if (user !== null) {
      const principal: Principal = { kind: "user", id: user.id };
      return { token: await deps.auth.issueToken(principal), principal };
    }

    const machine = await deps.store.findMachineByPublicKey(publicKey);
    if (machine !== null) {
      const principal: Principal = { kind: "machine", id: machine.id };
      return { token: await deps.auth.issueToken(principal), principal };
    }

    return sendUnauthorized(reply);
  });

  app.get("/auth/verify", async (request, reply) => {
    const { token } = request.query as { token?: unknown };
    if (typeof token !== "string" || token.length === 0) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const tokenHash = hashBearerToken(token);
    const verification = await deps.store.consumeEmailVerification(tokenHash, Date.now());
    if (verification === null) {
      return reply.code(400).send(INVALID_OR_EXPIRED_TOKEN);
    }

    await deps.store.setUserEmailVerified(verification.userId, Date.now());
    return { ok: true };
  });

  app.post("/workspaces", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const parsed = WorkspaceCreateRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const workspace = await deps.store.createWorkspace({ name: parsed.data.name, ownerUserId: principal.id });
    emitOrg(deps, { type: "org", change: "workspace.created", workspaceId: workspace.id }, [principal.id]);
    return toWorkspaceInfo(workspace, "owner");
  });

  app.get("/org", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const rows = await deps.store.listWorkspacesForUser(principal.id);
    const workspaces: OrgTree["workspaces"] = [];
    for (const row of rows) {
      const projects = [];
      for (const project of await deps.store.listWorkspaceProjects(row.workspace.id)) {
        const checkouts = (await deps.store.listCheckoutsForProject(project.id)).map(toOrgCheckoutInfo);
        projects.push({
          projectId: project.id,
          workspaceId: project.workspaceId,
          name: project.name,
          createdAt: new Date(project.createdAt).toISOString(),
          checkouts,
        });
      }
      workspaces.push({
        workspaceId: row.workspace.id,
        name: row.workspace.name,
        role: row.role,
        createdAt: new Date(row.workspace.createdAt).toISOString(),
        projects,
      });
    }

    return { workspaces } satisfies OrgTree;
  });

  app.get("/workspaces", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const rows = await deps.store.listWorkspacesForUser(principal.id);
    return rows.map((row) => toWorkspaceInfo(row.workspace, row.role));
  });

  app.get("/workspaces/:id", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id } = request.params as { id: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (role === null) {
      return sendUnauthorized(reply);
    }

    const workspace = await deps.store.findWorkspace(id);
    if (workspace === null) {
      return sendUnauthorized(reply);
    }

    return toWorkspaceInfo(workspace, role as WorkspaceRole);
  });

  app.patch("/workspaces/:id", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const parsed = WorkspaceUpdateRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const { id } = request.params as { id: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (!canManage(role)) {
      return sendUnauthorized(reply);
    }

    const workspace = await deps.store.renameWorkspace(id, parsed.data.name);
    if (workspace === null) {
      return sendUnauthorized(reply);
    }

    return toWorkspaceInfo(workspace, role as WorkspaceRole);
  });

  app.delete("/workspaces/:id", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id } = request.params as { id: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (!canManage(role)) {
      return sendUnauthorized(reply);
    }

    const machines = await deps.store.listMachinesInWorkspace(id);
    if (machines.length > 0) {
      return reply.code(409).send(WORKSPACE_HAS_MACHINES);
    }

    const userIds = await workspaceMemberUserIds(deps.store, id);
    const deleted = await deps.store.deleteWorkspace(id);
    if (!deleted) {
      return sendUnauthorized(reply);
    }

    emitOrg(deps, { type: "org", change: "workspace.removed", workspaceId: id }, userIds);
    return { ok: true };
  });

  app.get("/workspaces/:id/members", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id } = request.params as { id: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (role === null) {
      return sendUnauthorized(reply);
    }

    const members = await deps.store.listWorkspaceMembers(id);
    const out: WorkspaceMemberInfo[] = [];
    for (const member of members) {
      const user = await deps.store.findUserById(member.userId);
      if (user) {
        out.push(toWorkspaceMemberInfo(member, user.displayName));
      }
    }
    return out;
  });

  app.post("/workspaces/:id/members", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const parsed = WorkspaceMemberRequest.safeParse(request.body);
    if (!parsed.success || parsed.data.role === "owner") {
      return reply.code(400).send(BAD_REQUEST);
    }

    const { id } = request.params as { id: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (!canManage(role)) {
      return sendUnauthorized(reply);
    }

    const targetUser = await deps.store.findUserById(parsed.data.userId);
    if (!targetUser) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const existing = await deps.store.findWorkspaceMember(id, parsed.data.userId);
    if (existing?.role === "owner") {
      return reply.code(409).send(FORBIDDEN);
    }

    const member = await deps.store.upsertWorkspaceMember({
      workspaceId: id,
      userId: parsed.data.userId,
      role: parsed.data.role,
    });
    if (targetUser.publicKey) {
      for (const machine of await deps.store.listMachinesInWorkspace(id)) {
        deps.shareEvents?.emit("share", {
          machineId: machine.id,
          userId: member.userId,
          role: toDaemonShareRole(member.role),
          publicKey: targetUser.publicKey,
          displayName: targetUser.displayName,
        } satisfies MachineShareInfo);
      }
    }
    emitOrg(deps, { type: "org", change: "member.changed", workspaceId: id }, [member.userId]);
    return toWorkspaceMemberInfo(member, targetUser.displayName);
  });

  app.patch("/workspaces/:id/members/:userId", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const parsed = WorkspaceMemberRequest.pick({ role: true }).safeParse(request.body);
    if (!parsed.success || parsed.data.role === "owner") {
      return reply.code(400).send(BAD_REQUEST);
    }

    const { id, userId } = request.params as { id: string; userId: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (!canManage(role)) {
      return sendUnauthorized(reply);
    }

    const existing = await deps.store.findWorkspaceMember(id, userId);
    if (existing === null) {
      return sendUnauthorized(reply);
    }
    if (existing.role === "owner") {
      return reply.code(409).send(FORBIDDEN);
    }

    const targetUser = await deps.store.findUserById(userId);
    if (!targetUser) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const member = await deps.store.upsertWorkspaceMember({
      workspaceId: id,
      userId,
      role: parsed.data.role,
    });
    if (targetUser.publicKey) {
      for (const machine of await deps.store.listMachinesInWorkspace(id)) {
        deps.shareEvents?.emit("share", {
          machineId: machine.id,
          userId: member.userId,
          role: toDaemonShareRole(member.role),
          publicKey: targetUser.publicKey,
          displayName: targetUser.displayName,
        } satisfies MachineShareInfo);
      }
    }
    emitOrg(deps, { type: "org", change: "member.changed", workspaceId: id }, [member.userId]);
    return toWorkspaceMemberInfo(member, targetUser.displayName);
  });

  app.delete("/workspaces/:id/members/:userId", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id, userId } = request.params as { id: string; userId: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (!canManage(role)) {
      return sendUnauthorized(reply);
    }

    const existing = await deps.store.findWorkspaceMember(id, userId);
    if (existing === null) {
      return sendUnauthorized(reply);
    }
    if (existing.role === "owner") {
      return reply.code(409).send(FORBIDDEN);
    }

    await deps.store.removeWorkspaceMember(id, userId);
    // Before the fan-out, unlike POST/PATCH, which emit it last. The row is already gone, so both
    // halves of the revocation are owed; this one needs no further reads and must not be lost to a
    // failure in the half that does. It is what re-derives the removed user's visibility rooms.
    emitOrg(deps, { type: "org", change: "member.changed", workspaceId: id }, [userId]);
    // The mirror image of the `share` fan-out on POST/PATCH above (issue #103). Without it the
    // relay stopped routing this user's traffic while every daemon in the workspace kept the role
    // it was last told, with no mechanism that could ever retract it.
    for (const machine of await deps.store.listMachinesInWorkspace(id)) {
      await emitDerivedMachineRole(deps, machine, userId);
    }
    return { ok: true };
  });

  app.get("/workspaces/:id/projects", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id } = request.params as { id: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (role === null) {
      return sendUnauthorized(reply);
    }

    return (await deps.store.listWorkspaceProjects(id)).map(toOrgProjectInfo);
  });

  app.post("/workspaces/:id/projects", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const parsed = OrgProjectCreateRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const { id } = request.params as { id: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (!canWrite(role)) {
      return sendUnauthorized(reply);
    }

    const project = await deps.store.createWorkspaceProject({ workspaceId: id, name: parsed.data.name });
    emitOrg(deps, { type: "org", change: "project.created", workspaceId: id, projectId: project.id }, await workspaceMemberUserIds(deps.store, id));
    return toOrgProjectInfo(project);
  });

  app.get("/projects/:id", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id } = request.params as { id: string };
    const role = await effectiveRole(deps.store, principal.id, { projectId: id });
    if (role === null) {
      return sendUnauthorized(reply);
    }

    const project = await deps.store.findWorkspaceProject(id);
    if (project === null) {
      return sendUnauthorized(reply);
    }

    return toOrgProjectInfo(project);
  });

  app.delete("/projects/:id", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id } = request.params as { id: string };
    const project = await deps.store.findWorkspaceProject(id);
    if (project === null || !(await canManageProject(deps.store, principal.id, project.id, project.workspaceId))) {
      return sendUnauthorized(reply);
    }

    const userIds = await workspaceMemberUserIds(deps.store, project.workspaceId);
    const deleted = await deps.store.deleteWorkspaceProject(id);
    if (!deleted) {
      return sendUnauthorized(reply);
    }

    emitOrg(deps, { type: "org", change: "project.removed", workspaceId: project.workspaceId, projectId: project.id }, userIds);
    return { ok: true };
  });

  /**
   * Creating a checkout asks three questions; deleting one asks the first (issue #104 item 5,
   * authorization matrix §C-5). Here: project `canWrite`, the machine in the project's workspace,
   * and `canRead` on that machine. In `DELETE /checkouts/:id`: project `canWrite`, and nothing
   * about the machine at all.
   *
   * **The asymmetry is intended.** A checkout is the project's own record of where its code sits,
   * so deleting a stale row is a project act — the machine may be gone, may have moved to another
   * workspace, or may never have been visible to the person tidying up, and none of that should
   * strand the row. Creating one is the opposite: it points the project at a *host*, which is a
   * claim about that host and needs the caller to be entitled to it.
   *
   * The consequence, pinned in `org.routes.test.ts`, is that one caller can be refused the
   * creation and allowed the deletion. Do not "fix" it by copying the machine checks into DELETE
   * or dropping them from POST; both directions lose something the other route needs.
   */
  app.post("/projects/:id/checkouts", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const parsed = CheckoutCreateRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const { id } = request.params as { id: string };
    const project = await deps.store.findWorkspaceProject(id);
    const role = await effectiveRole(deps.store, principal.id, { projectId: id });
    if (project === null || !canWrite(role)) {
      return sendUnauthorized(reply);
    }

    const machine = await deps.store.findMachine(parsed.data.machineId);
    if (machine === null || machine.workspaceId !== project.workspaceId) {
      return reply.code(400).send(MACHINE_NOT_IN_WORKSPACE);
    }

    const machineRole = await effectiveRole(deps.store, principal.id, { machineId: machine.id });
    if (!canRead(machineRole)) {
      return sendUnauthorized(reply);
    }

    const checkout = await deps.store.createCheckout({
      projectId: project.id,
      machineId: machine.id,
      path: parsed.data.path,
      ...(parsed.data.daemonProjectId !== undefined ? { daemonProjectId: parsed.data.daemonProjectId } : {}),
    });
    emitOrg(
      deps,
      { type: "org", change: "checkout.created", workspaceId: project.workspaceId, projectId: project.id, checkoutId: checkout.id },
      await workspaceMemberUserIds(deps.store, project.workspaceId),
    );
    return toOrgCheckoutInfo(checkout);
  });

  /**
   * Project `canWrite` and nothing else — deliberately narrower than the create route's three
   * checks (issue #104 item 5). The full argument is on `POST /projects/:id/checkouts` above; the
   * short version is that a checkout is the project's record of where its code sits, and a row
   * whose machine has moved, vanished, or was never visible to this caller must still be
   * removable by the project it belongs to.
   */
  app.delete("/checkouts/:id", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id } = request.params as { id: string };
    const checkout = await deps.store.findCheckout(id);
    if (checkout === null) {
      return sendUnauthorized(reply);
    }

    const project = await deps.store.findWorkspaceProject(checkout.projectId);
    const role = await effectiveRole(deps.store, principal.id, { projectId: checkout.projectId });
    if (project === null || !canWrite(role)) {
      return sendUnauthorized(reply);
    }

    const userIds = await workspaceMemberUserIds(deps.store, project.workspaceId);
    const deleted = await deps.store.deleteCheckout(id);
    if (deleted === null) {
      return sendUnauthorized(reply);
    }

    emitOrg(
      deps,
      { type: "org", change: "checkout.removed", workspaceId: project.workspaceId, projectId: project.id, checkoutId: checkout.id },
      userIds,
    );
    return { ok: true };
  });

  app.get("/projects/:id/members", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id } = request.params as { id: string };
    const role = await effectiveRole(deps.store, principal.id, { projectId: id });
    if (role === null) {
      return sendUnauthorized(reply);
    }

    const members = await deps.store.listProjectMembers(id);
    const out: WorkspaceMemberInfo[] = [];
    for (const member of members) {
      const user = await deps.store.findUserById(member.userId);
      if (user) {
        out.push(toProjectMemberInfo(member, user.displayName));
      }
    }
    return out;
  });

  app.post("/projects/:id/members", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const parsed = OrgProjectMemberRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const { id } = request.params as { id: string };
    const project = await deps.store.findWorkspaceProject(id);
    if (project === null || !(await canManageProject(deps.store, principal.id, project.id, project.workspaceId))) {
      return sendUnauthorized(reply);
    }

    const targetUser = await deps.store.findUserById(parsed.data.userId);
    if (!targetUser) {
      return reply.code(400).send(BAD_REQUEST);
    }

    // Before the membership check below, not after: an `owner` row is the refusal that matters,
    // and a row left over from before either guard existed can fail both. Answering 400 there
    // would report the lesser problem and hide the greater one (issue #102).
    const existing = await deps.store.findProjectMember(id, parsed.data.userId);
    if (existing?.role === "owner") {
      return reply.code(409).send(FORBIDDEN);
    }

    if (!(await isWorkspaceMember(deps.store, project.workspaceId, parsed.data.userId))) {
      return reply.code(400).send(USER_NOT_IN_WORKSPACE);
    }

    const member = await deps.store.upsertProjectMember({
      projectId: id,
      userId: parsed.data.userId,
      role: parsed.data.role,
    });
    return toProjectMemberInfo(member, targetUser.displayName);
  });

  app.patch("/projects/:id/members/:userId", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const parsed = OrgProjectMemberRequest.pick({ role: true }).safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const { id, userId } = request.params as { id: string; userId: string };
    const project = await deps.store.findWorkspaceProject(id);
    if (project === null || !(await canManageProject(deps.store, principal.id, project.id, project.workspaceId))) {
      return sendUnauthorized(reply);
    }

    const existing = await deps.store.findProjectMember(id, userId);
    if (existing === null) {
      return sendUnauthorized(reply);
    }
    // Mirrors the workspace-member routes: an owner row is not something a manager may rewrite,
    // and rows predating the `RedeemableRole` bound on this route can still carry it (issue #102).
    if (existing.role === "owner") {
      return reply.code(409).send(FORBIDDEN);
    }

    // Same bound as POST, for the same reason and for one more: a row predating that bound must
    // not be *promotable*. `DELETE` deliberately carries no such check, so such a row can always
    // be cleared - refusing every verb would strand it.
    if (!(await isWorkspaceMember(deps.store, project.workspaceId, userId))) {
      return reply.code(400).send(USER_NOT_IN_WORKSPACE);
    }

    const targetUser = await deps.store.findUserById(userId);
    if (!targetUser) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const member = await deps.store.upsertProjectMember({
      projectId: id,
      userId,
      role: parsed.data.role,
    });
    return toProjectMemberInfo(member, targetUser.displayName);
  });

  app.delete("/projects/:id/members/:userId", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id, userId } = request.params as { id: string; userId: string };
    const project = await deps.store.findWorkspaceProject(id);
    if (project === null || !(await canManageProject(deps.store, principal.id, project.id, project.workspaceId))) {
      return sendUnauthorized(reply);
    }

    const existing = await deps.store.findProjectMember(id, userId);
    if (existing === null) {
      return sendUnauthorized(reply);
    }
    // As on `DELETE /workspaces/:id/members/:userId`: removing an owner is the same escalation as
    // demoting one. The escape hatch for a legacy owner row is deleting the project (issue #102).
    if (existing.role === "owner") {
      return reply.code(409).send(FORBIDDEN);
    }

    await deps.store.removeProjectMember(id, userId);
    return { ok: true };
  });

  app.post("/workspaces/:id/invites", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const parsed = WorkspaceInviteRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const { id } = request.params as { id: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (!canManage(role)) {
      return sendUnauthorized(reply);
    }

    const invite = await deps.store.createWorkspaceInvite({
      workspaceId: id,
      role: parsed.data.role,
      createdByUserId: principal.id,
      expiresAt: Date.now() + deps.inviteTtlMs,
    });
    return toWorkspaceInviteResponse(invite);
  });

  app.post("/invites/workspace/consume", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const parsed = WorkspaceInviteConsumeRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const invite = await deps.store.consumeWorkspaceInvite(parsed.data.code, principal.id, Date.now());
    if (invite === null) {
      return reply.code(400).send(INVALID_INVITE);
    }

    const workspace = await deps.store.findWorkspace(invite.workspaceId);
    if (workspace === null) {
      return reply.code(400).send(INVALID_INVITE);
    }

    return toWorkspaceInfo(workspace, invite.role);
  });

  app.post("/workspaces/:id/auth-keys", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const parsed = AuthKeyCreateRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const { id } = request.params as { id: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (!canManage(role)) {
      return sendUnauthorized(reply);
    }

    const { token, tokenHash } = generateAuthKey();
    const now = Date.now();
    // `AuthKeyCreateRequest` already bounds a *requested* ttl, but `inviteTtlMs` is operator
    // config and reaches the same field, so the fallback is clamped rather than trusted:
    // otherwise one line in `.env` mints enrollment secrets that outlive the deployment.
    const ttlMs = Math.min(
      parsed.data.ttlSeconds !== undefined ? parsed.data.ttlSeconds * 1000 : deps.inviteTtlMs,
      AUTH_KEY_MAX_TTL_SECONDS * 1000,
    );
    const authKey = await deps.store.createAuthKey({
      tokenHash,
      workspaceId: id,
      createdByUserId: principal.id,
      role: parsed.data.role,
      name: parsed.data.name,
      maxUses: parsed.data.maxUses,
      expiresAt: now + ttlMs,
    });

    return { authKey: token, info: toAuthKeyInfo(authKey) };
  });

  app.get("/workspaces/:id/auth-keys", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id } = request.params as { id: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (!canManage(role)) {
      return sendUnauthorized(reply);
    }

    return (await deps.store.listAuthKeys(id)).map(toAuthKeyInfo);
  });

  app.delete("/workspaces/:id/auth-keys/:keyId", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id, keyId } = request.params as { id: string; keyId: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: id });
    if (!canManage(role)) {
      return sendUnauthorized(reply);
    }

    const authKey = (await deps.store.listAuthKeys(id)).find((row) => row.id === keyId);
    if (authKey === undefined) {
      return sendUnauthorized(reply);
    }

    await deps.store.revokeAuthKey(keyId, Date.now());
    return { ok: true };
  });

  app.post("/invites", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (principal === null || principal.kind !== "user") {
      return sendUnauthorized(reply);
    }

    const parsed = InviteCreateRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    if (parsed.data.kind === "user") {
      return reply.code(410).send(USER_INVITES_REPLACED);
    }

    return reply.code(410).send(MACHINE_INVITES_REPLACED);
  });

  /**
   * Redeem a workspace auth key: the machine joins the workspace, and so does the person who ran
   * the command — when they say who they are.
   *
   * The route stays reachable without a bearer token, because a machine has no identity until this
   * call gives it one and a headless box has no human on it at all. But when the caller *does* send
   * a user token (issue #51), the credential the admin minted for a teammate does what it looks
   * like it does:
   *
   * - the machine is attributed to the **redeemer**, not to whoever minted the key. `effectiveRole`
   *   grants machine owners `owner` over their own machine, so this alone is what makes the
   *   teammate's `cadre ps` show the laptop they just enrolled;
   * - the redeemer becomes a member of the key's workspace **at the key's role**, so they can also
   *   see the rest of the workspace and be seen by it.
   *
   * Three bounds hold that open door narrow:
   *
   * 1. The role is the key's, and `RedeemableRole` refuses `owner` at mint time. A key that carries
   *    `owner` anyway (a row from before that bound, or one written straight into the database)
   *    grants **no** membership rather than an owner one — the machine still enrols, and the
   *    `membership: null` in the response is how the caller learns it. `consumeWorkspaceInvite`
   *    re-checks the same way; a mint-time bound alone is not one.
   * 2. An existing membership is never rewritten, in either direction. A `member` key cannot make
   *    an admin out of anyone, a stale `admin` key cannot re-promote someone who was demoted, and a
   *    `viewer` key handed to the workspace owner cannot demote them.
   * 3. A request that carries an `authorization` header which is not a valid *user* token is
   *    refused outright rather than quietly degraded to an anonymous enrolment: a machine token or
   *    an expired one silently spending a single-use key is exactly the failure this issue is
   *    about, and it is unrecoverable once the key is spent.
   */
  app.post("/enroll/machine", async (request, reply) => {
    const parsed = EnrollMachineWithKeyRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const authenticated = request.headers.authorization !== undefined;
    const redeemer = authenticated ? await readUserPrincipal(request, deps.auth) : null;
    if (authenticated && redeemer === null) {
      return sendUnauthorized(reply);
    }

    const tokenHash = hashAuthKey(parsed.data.authKey);
    const authKey = await deps.store.findAuthKeyByHash(tokenHash);
    const now = Date.now();
    if (
      authKey === null
      || authKey.revokedAt !== undefined
      || authKey.expiresAt <= now
      || (authKey.maxUses !== 0 && authKey.uses >= authKey.maxUses)
    ) {
      return reply.code(400).send(INVALID_AUTH_KEY);
    }

    const existing = await deps.store.findMachineByPublicKey(parsed.data.publicKey);
    if (existing !== null) {
      return reply.code(409).send(KEY_ALREADY_ENROLLED);
    }

    const incremented = await deps.store.incrementAuthKeyUses(authKey.id);
    if (incremented === null) {
      return reply.code(400).send(INVALID_AUTH_KEY);
    }

    const ownerUserId = redeemer?.id ?? authKey.createdByUserId;
    const machine = await deps.store.createMachine(parsed.data.publicKey, parsed.data.name, ownerUserId, authKey.workspaceId);

    let membership: { userId: string; role: WorkspaceRole } | null = null;
    if (redeemer !== null && isRedeemableRole(authKey.role)) {
      const member = await deps.store.addWorkspaceMemberIfAbsent({
        workspaceId: authKey.workspaceId,
        userId: redeemer.id,
        role: authKey.role,
      });
      membership = { userId: member.userId, role: member.role };
      // The fourth path that changes workspace membership, and until now the only one that said
      // nothing. Every other one emits `member.changed`, and the live layer now re-derives a
      // connected socket's registry visibility rooms from exactly that signal — so a redeemer who
      // joins a workspace by enrolling a machine would otherwise hold a socket that never hears
      // about the workspace it just joined, until it happened to reconnect.
      emitOrg(deps, { type: "org", change: "member.changed", workspaceId: authKey.workspaceId }, [member.userId]);
    }

    return { machineId: machine.id, workspaceId: authKey.workspaceId, role: authKey.role, ownerUserId, membership };
  });

  /**
   * The machines this caller has any relationship with — owned, shared with them, or in a workspace
   * they belong to.
   *
   * Previously every enrolled user saw every machine on the relay, which on a shared deployment
   * leaks the names and liveness of other tenants' hosts to anybody who can log in. `effectiveRole`
   * already encodes exactly the ownership/share/workspace ladder this needs; `null` means no layer
   * grants, which is the answer that must not appear in the list.
   *
   * A machine principal sees only itself: it has no user role anywhere, and asking the role resolver
   * about a machineId-as-userId would be nonsense rather than a restriction.
   */
  app.get("/machines", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const toInfo = (machine: Awaited<ReturnType<typeof deps.store.listMachines>>[number]) =>
      toMachineInfo(machine, deps.advertisements, deps.online.has(machine.id));

    const machines = await deps.store.listMachines();
    if (principal.kind === "machine") {
      return machines.filter((machine) => machine.id === principal.id).map(toInfo);
    }
    const visible = [];
    for (const machine of machines) {
      const role = await effectiveRole(deps.store, principal.id, { machineId: machine.id });
      if (canRead(role)) visible.push(toInfo(machine));
    }
    return visible;
  });

  app.get("/machines/:id/sessions", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id } = request.params as { id: string };
    // The same uniform 401 as `/machines/:id/keys`, and a **wider ladder** — the two are not the
    // same admission check, whatever an earlier version of this comment claimed (issue #104 item 4;
    // `app.test.ts` pins the difference).
    //
    // Here: `canRead(effectiveRole(..., { machineId }))`, which reaches workspace membership
    // through the fall-through in `effective-role.ts`, plus this machine's own principal for
    // itself. There: the machine's owner or an explicit sharee only, and no machine principal at
    // all. So a workspace `admin` who is neither owner nor sharee gets 200 here and 401 there.
    //
    // That is deliberate rather than an oversight. A key grant is addressed to a *person* — it is
    // that person's copy of a session key — so only their own relationship to the machine can
    // produce it, and inheriting one from a role would hand out a credential nobody issued to
    // them. A session id and its live status are neither addressed to anyone nor secret; they are
    // what a workspace member needs to find the work, and the payload behind them stays sealed.
    //
    // The 401 rather than a 403 is the concealment rule both share: a caller with no relationship
    // to this machine must not be able to tell "exists but not yours" from "does not exist".
    if (principal.kind !== "machine" || principal.id !== id) {
      const role = await effectiveRole(deps.store, principal.id, { machineId: id });
      if (!canRead(role)) return sendUnauthorized(reply);
    }
    return deps.store.listSessions(id);
  });

  app.get("/machines/:id/keys", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (!principal || principal.kind !== "user") return sendUnauthorized(reply);
    const { id } = request.params as { id: string };
    const machine = await deps.store.findMachine(id);
    // uniform 401 — no machine/ownership enumeration (3R: sharees may fetch their grants)
    const allowed = machine !== null &&
      (machine.ownerUserId === principal.id || (await deps.store.findShare(machine.id, principal.id)) !== null);
    if (!machine || !allowed) return sendUnauthorized(reply);
    return await deps.store.listKeyGrants(id, principal.id);
  });

  app.post("/machines/:id/key-grants", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { id } = request.params as { id: string };
    const parsed = KeyGrant.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const grant = parsed.data;
    if (grant.machineId !== id) return reply.code(400).send(BAD_REQUEST);
    // Uniform 401 on all four refusals, like every sibling `/machines/:id/*` route (issue #104
    // item 2). This route used to answer 404 for an unknown machine and 403 for the rest, which
    // made it a machine-enumeration oracle: one valid user token was enough to probe ids, learn
    // which exist, and learn which have a workspace attached. The 400s above stay 400 — they are
    // about the *body*, which the caller already knows, and reveal nothing about this relay.
    const machine = await deps.store.findMachine(id);
    if (machine === null) return sendUnauthorized(reply);
    if (machine.workspaceId === undefined) return sendUnauthorized(reply);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: machine.workspaceId });
    if (!canWrite(role)) return sendUnauthorized(reply);
    const canPostForGrantee = principal.id === grant.granteeUserId || role === "owner" || role === "admin";
    if (!canPostForGrantee) return sendUnauthorized(reply);
    await deps.store.upsertKeyGrant(grant);
    return { ok: true };
  });

  app.get("/machines/:id/owner", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    const { id } = request.params as { id: string };
    const machine = await deps.store.findMachine(id);
    const allowed =
      machine !== null &&
      ((principal?.kind === "machine" && principal.id === id) ||
        (principal?.kind === "user" && principal.id === machine.ownerUserId));
    if (!machine || !allowed) return sendUnauthorized(reply);
    const owner = await deps.store.findUserById(machine.ownerUserId);
    if (!owner) return sendUnauthorized(reply);
    if (!owner.publicKey) return sendUnauthorized(reply);
    return { userId: owner.id, publicKey: owner.publicKey, displayName: owner.displayName };
  });

  /**
   * F1 (bundled-daemon design §15): the operator-visible half of the writer lease. A
   * state dir copied onto a second host cannot be seen locally, so this is where a user
   * finds out their machine identity is in use twice: `conflictCount` counts archive
   * writes and uplink claims the relay refused because they came from a writer that does
   * not hold the lease, and `writerId` identifies the process that currently does.
   */
  app.get("/machines/:id/fence", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    const { id } = request.params as { id: string };
    const machine = await deps.store.findMachine(id);
    const allowed =
      machine !== null &&
      ((principal?.kind === "machine" && principal.id === id) ||
        (principal?.kind === "user" && principal.id === machine.ownerUserId));
    if (!machine || !allowed) return sendUnauthorized(reply); // uniform deny
    const fence = await deps.store.getMachineFence(id);
    if (fence === null) return reply.code(404).send(NOT_FOUND);
    return fence;
  });

  /**
   * The people the caller shares a workspace with, and the caller.
   *
   * # Why this is not the whole directory
   *
   * It used to be: every user on the relay, with display name and live online status, to **any**
   * principal — a machine uplink token included. `GET /machines` was narrowed for exactly this
   * reason, and the comment there argues the case for this route word for word: on a shared
   * deployment it leaks the names and liveness of other tenants to anybody who can log in.
   *
   * The directory is also an enumeration surface. The project-member escalation (#102) needed a
   * list of user ids to pick a target from, and this route was it.
   *
   * # Why the consumers survive it
   *
   * Both are *machine-share* pickers, not workspace-member pickers — `SharePanel.tsx` via
   * `relay/shares.ts`, and the CLI's share command. Sharing a machine with someone you have no
   * workspace in common with was never a supported flow: `POST /machines/:id/shares` is
   * owner-only and refuses a sharee with no public key. Bringing an outsider in is what
   * `POST /workspaces/:id/invites` is for.
   *
   * Machine principals are refused outright. No daemon path reads this route; the daemon's
   * directory needs are served by `GET /machines/:id/shares`, which is scoped to one machine.
   */
  app.get("/users", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }
    const [users, online] = await Promise.all([
      deps.store.listUsersVisibleTo(principal.id),
      deps.presence.listOnline(),
    ]);
    const onlineSet = new Set(online);
    return users.map((user) => ({ userId: user.id, displayName: user.displayName, online: onlineSet.has(user.id) }));
  });

  app.get("/ice-servers", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const cfg = deps.iceConfig ?? {};
    const ttlSeconds = cfg.turnTtlSeconds ?? 3600;
    const iceServers: IceServer[] = [];
    if (cfg.stunUrl) iceServers.push({ urls: [cfg.stunUrl] });
    if (cfg.turnSecret && cfg.turnUrl) {
      const { username, credential } = turnCredential(cfg.turnSecret, principal.id, ttlSeconds, Date.now());
      iceServers.push({ urls: [cfg.turnUrl, ...(cfg.turnTlsUrl ? [cfg.turnTlsUrl] : [])], username, credential });
    }
    return { iceServers, ttlSeconds } satisfies IceServersResponse;
  });

  app.post("/machines/:id/shares", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (!principal || principal.kind !== "user") return sendUnauthorized(reply);
    const { id } = request.params as { id: string };
    const machine = await deps.store.findMachine(id);
    if (!machine || machine.ownerUserId !== principal.id) return sendUnauthorized(reply); // uniform deny
    const parsed = ShareCreateRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const sharee = await deps.store.findUserById(parsed.data.userId);
    if (!sharee) return reply.code(400).send(BAD_REQUEST);
    if (!sharee.publicKey) return reply.code(400).send(BAD_REQUEST);
    if (sharee.id === machine.ownerUserId) return reply.code(400).send(BAD_REQUEST); // self-share would downgrade the owner
    const share = await deps.store.upsertShare(machine.id, sharee.id, parsed.data.role);
    deps.shareEvents?.emit("share", {
      machineId: share.machineId, userId: share.userId, role: share.role,
      publicKey: sharee.publicKey, displayName: sharee.displayName,
    } satisfies MachineShareInfo);
    return { machineId: share.machineId, userId: share.userId, role: share.role };
  });

  /**
   * Withdraw an explicit share (issue #104 item 6; authorization matrix §C-8).
   *
   * There was no revocation path at all before this: `POST /machines/:id/shares` writes a `Share`
   * row and nothing removed one, so a share — including the `observer` share that downgrades a
   * workspace `admin` to `viewer`, which `effective-role.test.ts` pins as intended — was permanent
   * short of a database edit. The signal issue #103 needed for workspace-member removal is exactly
   * the one this route needs, which is why they land together.
   *
   * Owner-only and a uniform 401 on every refusal, matching `POST` above: an unknown machine, one
   * that belongs to somebody else, one with no such share, and a machine principal are one answer,
   * so this route cannot be used to enumerate machines or their sharees.
   *
   * The user id is a path parameter rather than a body: DELETE with a body is poorly supported
   * across proxies and clients, and `(machineId, userId)` is the share's identity — the same
   * compound key the store is indexed by.
   */
  app.delete("/machines/:id/shares/:userId", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (!principal || principal.kind !== "user") return sendUnauthorized(reply);
    const { id, userId } = request.params as { id: string; userId: string };
    const machine = await deps.store.findMachine(id);
    if (!machine || machine.ownerUserId !== principal.id) return sendUnauthorized(reply); // uniform deny
    if (!(await deps.store.deleteShare(machine.id, userId))) return sendUnauthorized(reply);
    // Not necessarily a revocation: the sharee may be a member of this machine's workspace, whose
    // role the share was overriding. `emitDerivedMachineRole` re-derives instead of assuming.
    await emitDerivedMachineRole(deps, machine, userId);
    return { ok: true };
  });

  app.get("/machines/:id/shares", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    const { id } = request.params as { id: string };
    const machine = await deps.store.findMachine(id);
    const allowed = machine !== null && principal !== null &&
      ((principal.kind === "machine" && principal.id === id) ||
        (principal.kind === "user" && principal.id === machine.ownerUserId));
    if (!machine || !allowed) return sendUnauthorized(reply);
    return await computeMachineShares(deps.store, id);
  });

  const webRoot = resolveWebRoot(deps.webRoot);
  if (webRoot) {
    await app.register(fastifyStatic, {
      root: webRoot,
      prefix: "/",
      index: ["index.html"],
    });
    for (const path of ["/login", "/register", "/verify", "/device"]) {
      app.get(path, async (_request, reply) => reply.sendFile("index.html"));
    }
    app.log.info(`serving web bundle from ${webRoot}`);
  } else if (deps.webRoot !== undefined) {
    // The bundle is optional (an image may ship API-only) and WEB_ROOT always has a
    // value, so say which of the two happened - otherwise a missing bundle looks like a
    // working relay until someone opens /login or the `cadre login` device page.
    app.log.warn(`no web bundle at ${deps.webRoot}; serving API only (/, /login, /device will 404)`);
  }

  return app;
}

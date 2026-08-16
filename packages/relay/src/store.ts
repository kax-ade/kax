import { randomUUID } from "node:crypto";
import { RedeemableRole } from "@cadre/protocol";
import type { KeyGrant, RegistrySession } from "@cadre/protocol";
import { generateInviteCode } from "./crypto.js";
import { decideFenceClaim } from "./fence.js";

export type UserRow = {
  id: string;
  publicKey?: string;
  displayName: string;
  isAdmin: boolean;
  email?: string;
  passwordHash?: string;
  emailVerifiedAt?: number;
  recoveryPublicKey?: string;
  recoveryCodeWrap?: string;
  createdAt?: number;
};

export type MachineRow = {
  id: string;
  publicKey: string;
  name: string;
  ownerUserId: string;
  workspaceId?: string;
  lastSeenAt: number;
};

/**
 * F1: the relay-side half of the cross-host writer lease (bundled-daemon design §15).
 *
 * `fenceEpoch` is the highest epoch any daemon has ever claimed for this machine id over
 * the machine-authenticated uplink; 0 means never claimed. `writerId` names the process
 * that holds it — two hosts restored from the same state dir share a counter, so the
 * epoch alone cannot tell them apart. The conflict fields are the durable, operator-
 * visible evidence that one identity is being used twice.
 */
export type MachineFenceRow = {
  machineId: string;
  fenceEpoch: number;
  writerId?: string;
  claimedAt?: number;
  conflictCount: number;
  conflictAt?: number;
};

export type MachineFenceClaim = {
  /**
   * `claimed` — this lease is now the writer (a strictly higher epoch, or the first ever).
   * `held`    — the same process re-presenting the lease it already holds (a reconnect).
   * `fenced`  — a lower epoch, or an equal epoch from a different process: refused.
   */
  outcome: "claimed" | "held" | "fenced";
  fence: MachineFenceRow;
  /** Set on `claimed` when a *different* writer held the epoch being superseded. */
  supersededWriterId?: string;
};

export type InviteKind = "user" | "machine";

export type InviteRow = {
  code: string;
  kind: InviteKind;
  createdByUserId: string;
  expiresAt: number;
  usedByPrincipalId?: string;
};

export type ShareRole = "collaborator" | "observer";

export type ShareRow = {
  machineId: string;
  userId: string;
  role: ShareRole;
  createdAt: number;
};

export type DeviceKind = "cli" | "desktop" | "web";

export type DeviceRow = {
  id: string;
  userId: string;
  publicKey: string;
  kind: DeviceKind;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  revokedAt?: number;
};

export type UserRecoveryWrapRow = {
  userId: string;
  deviceId: string;
  boxed: string;
  nonce: string;
  senderPublicKey: string;
  createdAt: number;
};

export type RecoveryShareRow = {
  id: string;
  userId: string;
  guardianDeviceId: string;
  threshold: number;
  totalShares: number;
  sealedShare: string;
  nonce: string;
  senderPublicKey: string;
  createdAt: number;
};

export type OrgRecoveryShareRow = {
  id: string;
  workspaceId: string;
  /** Org public key generation this share reconstructs; absent on legacy rows. */
  orgRecoveryPublicKey?: string;
  adminDeviceId: string;
  threshold: number;
  totalShares: number;
  sealedShare: string;
  nonce: string;
  senderPublicKey: string;
  createdAt: number;
};

export type SessionArchiveStatus = "active" | "complete" | "failed";
export type ArchiveVendor = "claude" | "codex";
export type ArchiveKeyWrapRecipient = "owner" | "org";

export type SessionArchiveRow = {
  id: string;
  sessionId: string;
  workspaceId: string;
  ownerUserId: string;
  machineId?: string;
  vendor: ArchiveVendor;
  status: SessionArchiveStatus;
  currentKeyId: number;
  /** Last applied rotation operation id; makes rotate-key retries idempotent. */
  lastRotationId?: string;
  chunkCount: number;
  totalBytes: number;
  parentSessionId?: string;
  createdAt: number;
  updatedAt: number;
};

export type ArchiveChunkRow = {
  archiveId: string;
  index: number;
  keyId: number;
  objectKey: string;
  nonce: string;
  size: number;
  confirmed: boolean;
  createdAt: number;
  confirmedAt?: number;
};

export type ArchiveKeyWrapRow = {
  archiveId: string;
  keyId: number;
  recipient: ArchiveKeyWrapRecipient;
  boxed: string;
  nonce: string;
  senderPublicKey: string;
  createdAt: number;
};

export type EmailVerificationRow = {
  tokenHash: string;
  userId: string;
  expiresAt: number;
  consumedAt?: number;
};

export type RefreshTokenRow = {
  tokenHash: string;
  userId: string;
  deviceId?: string;
  expiresAt: number;
  revokedAt?: number;
  createdAt: number;
};

export type WorkspaceRole = "owner" | "admin" | "member" | "viewer";

/**
 * Whether a credential carrying this role may be redeemed at all.
 *
 * `owner` is refused when a workspace invite or an auth key is *minted*, but a stored row is not
 * evidence that the bound was in force when it was written: rows predating that check, or a
 * database an attacker can write to, both reach redemption carrying `owner`. So redemption
 * re-checks rather than trusting the row — a credential is only as bounded as its least-checked
 * end. The rule itself comes from the same schema the mint-time refusal uses, so there is one
 * definition of "what a bearer secret may grant" rather than two that can drift.
 */
export function isRedeemableRole(role: WorkspaceRole): boolean {
  return RedeemableRole.safeParse(role).success;
}

export type WorkspaceRow = {
  id: string;
  name: string;
  createdAt: number;
  archiveEnabled?: boolean;
  archiveRetentionDays?: number;
  recoveryMode?: "none" | "guardians" | "org-key";
  orgRecoveryPublicKey?: string;
};

export type WorkspaceMemberRow = {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  createdAt: number;
};

export type WorkspaceProjectRow = {
  id: string;
  workspaceId: string;
  name: string;
  createdAt: number;
};

export type WorkspaceProjectCheckoutRow = {
  id: string;
  projectId: string;
  machineId: string;
  path: string;
  daemonProjectId?: string;
  createdAt: number;
};

export type WorkspaceProjectMemberRow = {
  projectId: string;
  userId: string;
  role: WorkspaceRole;
};

export type WorkspaceInviteRow = {
  code: string;
  workspaceId: string;
  role: WorkspaceRole;
  createdByUserId: string;
  expiresAt: number;
  usedByUserId?: string;
  createdAt: number;
};

export type AuthKeyRow = {
  id: string;
  tokenHash: string;
  workspaceId: string;
  createdByUserId: string;
  role: WorkspaceRole;
  name: string;
  maxUses: number;
  uses: number;
  expiresAt: number;
  revokedAt?: number;
  createdAt: number;
};

export type DeviceAuthStatus = "pending" | "approved" | "denied" | "consumed";

export type DeviceAuthRequestRow = {
  id: string;
  deviceCodeHash: string;
  userCode: string;
  status: DeviceAuthStatus;
  deviceKind: string;
  devicePublicKey?: string;
  userId?: string;
  expiresAt: number;
  createdAt: number;
};

export interface RelayStore {
  listUsers(): Promise<UserRow[]>;
  /**
   * The users a caller is allowed to see: those sharing at least one workspace with them, plus
   * themselves.
   *
   * `listUsers` returns **every user on the relay** and is what `GET /users` used to serve to any
   * principal, machine tokens included. `GET /machines` was narrowed for exactly this reason --
   * "every enrolled user saw every machine on the relay, which on a shared deployment leaks the
   * names and liveness of other tenants' hosts to anybody who can log in" (app.ts) -- and the same
   * argument applies verbatim to the people. The directory is also the enumeration surface that
   * made the project-member escalation of #102 practical.
   *
   * Self is always included: the caller already knows they exist, and a share picker that omitted
   * them would be reporting something false rather than concealing something true.
   *
   * `listUsers` now has **no route consumer at all** — this replaced its only one. It stays
   * because the store suite covers it and because the Go port has to decide deliberately whether
   * an unfiltered read exists there, rather than inheriting one by transcription.
   */
  listUsersVisibleTo(userId: string): Promise<UserRow[]>;

  bootstrapAdmin(publicKey: string, displayName: string): Promise<UserRow | null>;
  findUserByPublicKey(publicKey: string): Promise<UserRow | null>;
  findUserById(userId: string): Promise<UserRow | null>;
  findMachineByPublicKey(publicKey: string): Promise<MachineRow | null>;
  findMachine(machineId: string): Promise<MachineRow | null>;
  isAdmin(userId: string): Promise<boolean>;
  createUser(publicKey: string, displayName: string): Promise<UserRow>;
  createMachine(publicKey: string, name: string, ownerUserId: string, workspaceId?: string): Promise<MachineRow>;
  createInvite(kind: InviteKind, createdByUserId: string, expiresAt: number): Promise<InviteRow>;
  consumeInvite(code: string, kind: InviteKind, now: number): Promise<InviteRow | null>;
  touchMachine(machineId: string, lastSeenAt: number): Promise<void>;
  listMachines(): Promise<MachineRow[]>;
  /**
   * F1: atomically compare-and-set the machine's writer lease. Must be called only for a
   * claim proven over the machine-authenticated uplink socket — an HTTP caller presenting
   * a lease may never raise the high-water mark, or a duplicated host could take the lease
   * simply by asserting a larger number. Returns null when the machine does not exist.
   */
  claimMachineFence(input: { machineId: string; fenceEpoch: number; writerId: string; now: number }): Promise<MachineFenceClaim | null>;
  getMachineFence(machineId: string): Promise<MachineFenceRow | null>;
  /** F1: durable evidence of a refused write from a non-holder. */
  recordMachineFenceConflict(machineId: string, now: number): Promise<MachineFenceRow | null>;
  upsertSession(session: RegistrySession): Promise<void>;
  removeSession(sessionId: string): Promise<void>;
  findSession(sessionId: string): Promise<RegistrySession | null>;
  listSessions(machineId: string): Promise<RegistrySession[]>;
  /** Idempotent upsert keyed by (machineId, scope, sessionId ?? "", granteeUserId). */
  upsertKeyGrant(grant: KeyGrant): Promise<void>;
  listKeyGrants(machineId: string, granteeUserId: string): Promise<KeyGrant[]>;
  /** Idempotent upsert keyed by (machineId, userId); re-share updates the role. */
  upsertShare(machineId: string, userId: string, role: ShareRow["role"]): Promise<ShareRow>;
  findShare(machineId: string, userId: string): Promise<ShareRow | null>;
  /**
   * Drop an explicit share. `false` when there was none — the row is the whole state, so the
   * caller can tell "revoked" from "there was nothing to revoke" without a prior read.
   *
   * Scoped by both ids, deliberately. A `deleteMany where: { id }` shape would look complete on
   * its own and rely on the handler for containment, which is the porting hole §C-7 of the
   * authorization matrix describes for `revokeAuthKey`.
   */
  deleteShare(machineId: string, userId: string): Promise<boolean>;
  listShares(machineId: string): Promise<ShareRow[]>;
  /**
   * The other direction of {@link listShares}: every machine explicitly shared *with* one user.
   *
   * The registry fan-out needs this. `effectiveRole` answers "may this user see machine X?" one
   * machine at a time, which is the right shape for a request about a named machine and the wrong
   * shape for a socket that must be told which machines it may hear about — asking it per machine is
   * the N+1 `GET /machines` already has. One indexed read by `userId` answers it instead.
   */
  listSharesForUser(userId: string): Promise<ShareRow[]>;
  findUserByEmail(email: string): Promise<UserRow | null>;
  createUserWithPassword(input: {
    email: string;
    passwordHash: string;
    displayName: string;
    emailVerifiedAt?: number;
  }): Promise<UserRow>;
  setUserEmailVerified(userId: string, now: number): Promise<UserRow | null>;
  createDevice(input: {
    userId: string;
    publicKey: string;
    kind: DeviceKind;
    name: string;
  }): Promise<DeviceRow>;
  findDeviceByPublicKey(publicKey: string): Promise<DeviceRow | null>;
  listDevices(userId: string): Promise<DeviceRow[]>;
  revokeDevice(deviceId: string, now: number): Promise<DeviceRow | null>;
  setUserRecoveryKey(input: { userId: string; recoveryPublicKey: string; recoveryCodeWrap: string }): Promise<UserRow | null>;
  getUserRecoveryKey(userId: string): Promise<{ recoveryPublicKey: string; recoveryCodeWrap: string } | null>;
  upsertUserRecoveryWrap(input: { userId: string; deviceId: string; boxed: string; nonce: string; senderPublicKey: string }): Promise<UserRecoveryWrapRow>;
  findUserRecoveryWrap(userId: string, deviceId: string): Promise<UserRecoveryWrapRow | null>;
  listUserRecoveryWraps(userId: string): Promise<UserRecoveryWrapRow[]>;
  createRecoveryShare(input: { userId: string; guardianDeviceId: string; threshold: number; totalShares: number; sealedShare: string; nonce: string; senderPublicKey: string }): Promise<RecoveryShareRow>;
  replaceRecoveryShares(userId: string, shares: { guardianDeviceId: string; threshold: number; totalShares: number; sealedShare: string; nonce: string; senderPublicKey: string }[]): Promise<RecoveryShareRow[]>;
  listRecoveryShares(userId: string): Promise<RecoveryShareRow[]>;
  findRecoveryShareForDevice(userId: string, guardianDeviceId: string): Promise<RecoveryShareRow | null>;
  deleteRecoveryShare(id: string): Promise<boolean>;
  createOrgRecoveryShare(input: { workspaceId: string; adminDeviceId: string; threshold: number; totalShares: number; sealedShare: string; nonce: string; senderPublicKey: string }): Promise<OrgRecoveryShareRow>;
  provisionOrgRecovery(input: {
    workspaceId: string;
    orgRecoveryPublicKey: string;
    shares: { adminDeviceId: string; threshold: number; totalShares: number; sealedShare: string; nonce: string; senderPublicKey: string }[];
  }): Promise<{ workspace: WorkspaceRow; shares: OrgRecoveryShareRow[] } | null>;
  clearOrgRecovery(workspaceId: string): Promise<WorkspaceRow | null>;
  listOrgRecoveryShares(workspaceId: string): Promise<OrgRecoveryShareRow[]>;
  findOrgRecoveryShareForDevice(workspaceId: string, adminDeviceId: string): Promise<OrgRecoveryShareRow | null>;
  deleteOrgRecoveryShare(id: string): Promise<boolean>;
  // ---- T2 archive ----
  updateWorkspaceArchiveSettings(input: {
    workspaceId: string;
    archiveEnabled?: boolean;
    archiveRetentionDays?: number;
    recoveryMode?: "none" | "guardians" | "org-key";
    orgRecoveryPublicKey?: string | null;
  }): Promise<WorkspaceRow | null>;

  createSessionArchive(input: {
    sessionId: string;
    workspaceId: string;
    ownerUserId: string;
    machineId?: string;
    vendor: ArchiveVendor;
    parentSessionId?: string;
  }): Promise<SessionArchiveRow>;
  findSessionArchive(sessionId: string): Promise<SessionArchiveRow | null>;
  findSessionArchiveById(archiveId: string): Promise<SessionArchiveRow | null>;
  updateSessionArchiveStatus(archiveId: string, status: SessionArchiveStatus): Promise<SessionArchiveRow | null>;
  /**
   * Advances the archive's key epoch. When `operationId` is supplied it is compared
   * against the most recently applied one, so an immediate retry after a lost response
   * returns the epoch the first attempt created instead of burning another.
   *
   * Only the latest id is remembered: a retry that arrives after a *different*
   * rotation has since been applied will advance the epoch again. That costs an empty
   * epoch, not correctness - readers derive epochs from the chunks that exist.
   */
  incrementArchiveKeyId(archiveId: string, operationId?: string): Promise<number | null>;
  listSessionArchivesByWorkspace(workspaceId: string): Promise<SessionArchiveRow[]>;
  deleteSessionArchive(archiveId: string): Promise<boolean>;

  /**
   * Registers (or re-stamps) a chunk slot. When `expectedKeyId` is supplied the write
   * is conditional on the archive still being at that epoch, and returns null if it
   * has rotated — the check has to be atomic with the insert, or a rotation landing
   * between the two would stamp the chunk with an epoch whose wraps hold another key.
   */
  registerArchiveChunk(input: {
    archiveId: string;
    index: number;
    keyId: number;
    objectKey: string;
    expectedKeyId?: number;
  }): Promise<ArchiveChunkRow | null>;
  /**
   * Marks a registered chunk durable. When `expectedKeyId` is supplied the write is
   * skipped if the slot has been re-stamped to another epoch, and the unchanged row
   * is returned so the caller can detect that its registration was superseded.
   */
  confirmArchiveChunk(input: {
    archiveId: string;
    index: number;
    nonce: string;
    size: number;
    expectedKeyId?: number;
  }): Promise<ArchiveChunkRow | null>;
  listArchiveChunks(archiveId: string): Promise<ArchiveChunkRow[]>;
  listUnconfirmedChunksOlderThan(cutoffMs: number): Promise<ArchiveChunkRow[]>;
  deleteArchiveChunk(archiveId: string, index: number): Promise<boolean>;

  upsertArchiveKeyWrap(input: {
    archiveId: string;
    keyId: number;
    recipient: ArchiveKeyWrapRecipient;
    boxed: string;
    nonce: string;
    senderPublicKey: string;
  }): Promise<ArchiveKeyWrapRow>;
  listArchiveKeyWraps(archiveId: string): Promise<ArchiveKeyWrapRow[]>;
  findArchiveKeyWrap(archiveId: string, recipient: ArchiveKeyWrapRecipient, keyId: number): Promise<ArchiveKeyWrapRow | null>;
  createEmailVerification(input: {
    tokenHash: string;
    userId: string;
    expiresAt: number;
  }): Promise<EmailVerificationRow>;
  consumeEmailVerification(tokenHash: string, now: number): Promise<EmailVerificationRow | null>;
  createRefreshToken(input: {
    tokenHash: string;
    userId: string;
    deviceId?: string;
    expiresAt: number;
  }): Promise<RefreshTokenRow>;
  findRefreshToken(tokenHash: string): Promise<RefreshTokenRow | null>;
  revokeRefreshToken(tokenHash: string, now: number): Promise<RefreshTokenRow | null>;
  createWorkspace(input: { name: string; ownerUserId: string }): Promise<WorkspaceRow>;
  findWorkspace(workspaceId: string): Promise<WorkspaceRow | null>;
  listWorkspacesForUser(userId: string): Promise<{ workspace: WorkspaceRow; role: WorkspaceRole }[]>;
  /** Workspaces that set a finite archive retention, for the retention sweep. */
  listWorkspacesWithArchiveRetention(): Promise<WorkspaceRow[]>;
  renameWorkspace(workspaceId: string, name: string): Promise<WorkspaceRow | null>;
  deleteWorkspace(workspaceId: string): Promise<boolean>;
  upsertWorkspaceMember(input: { workspaceId: string; userId: string; role: WorkspaceRole }): Promise<WorkspaceMemberRow>;
  /**
   * Add a membership only when the user has none, and return the role they hold either way.
   *
   * The redemption paths (`POST /enroll/machine`, `POST /invites/workspace/consume`) use this
   * instead of {@link RelayStore.upsertWorkspaceMember} because a redeemed credential must not be
   * able to *rewrite* a role. Upserting let a stale `admin` credential re-promote someone who had
   * been demoted, and let a `viewer` credential handed to the workspace owner demote them — both
   * are role changes performed by whoever holds a bearer secret rather than by a manager calling
   * `PATCH /workspaces/:id/members/:userId`, which is the route that is allowed to do it.
   */
  addWorkspaceMemberIfAbsent(input: { workspaceId: string; userId: string; role: WorkspaceRole }): Promise<WorkspaceMemberRow>;
  findWorkspaceMember(workspaceId: string, userId: string): Promise<WorkspaceMemberRow | null>;
  listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMemberRow[]>;
  /**
   * Removes the membership **and** every project-member row the user holds in that workspace.
   *
   * A project-member row is an override of a workspace role, not a grant that stands on its own:
   * `effectiveRole` returns it verbatim, so a row left behind by a departing member keeps handing
   * them read and write access to the project while they are absent from
   * `GET /workspaces/:id/members` and from their own `GET /org`. That is the escalation of issue
   * #102 reached by leaving instead of by joining, so the cascade lives here rather than in the
   * one handler that happens to call this today - the route-side bound
   * (`POST`/`PATCH /projects/:id/members` refusing a non-member target) is only half an invariant
   * if the other end can quietly break it.
   */
  removeWorkspaceMember(workspaceId: string, userId: string): Promise<boolean>;
  createWorkspaceProject(input: { workspaceId: string; name: string }): Promise<WorkspaceProjectRow>;
  findWorkspaceProject(projectId: string): Promise<WorkspaceProjectRow | null>;
  listWorkspaceProjects(workspaceId: string): Promise<WorkspaceProjectRow[]>;
  createCheckout(input: { projectId: string; machineId: string; path: string; daemonProjectId?: string }): Promise<WorkspaceProjectCheckoutRow>;
  findCheckout(checkoutId: string): Promise<WorkspaceProjectCheckoutRow | null>;
  listCheckoutsForProject(projectId: string): Promise<WorkspaceProjectCheckoutRow[]>;
  listCheckoutsForUser(userId: string): Promise<{ checkout: WorkspaceProjectCheckoutRow; projectName: string; workspaceId: string }[]>;
  deleteCheckout(checkoutId: string): Promise<WorkspaceProjectCheckoutRow | null>;
  setCheckoutDaemonProjectId(checkoutId: string, daemonProjectId: string): Promise<WorkspaceProjectCheckoutRow | null>;
  deleteWorkspaceProject(projectId: string): Promise<boolean>;
  upsertProjectMember(input: { projectId: string; userId: string; role: WorkspaceRole }): Promise<WorkspaceProjectMemberRow>;
  findProjectMember(projectId: string, userId: string): Promise<WorkspaceProjectMemberRow | null>;
  listProjectMembers(projectId: string): Promise<WorkspaceProjectMemberRow[]>;
  removeProjectMember(projectId: string, userId: string): Promise<boolean>;
  createWorkspaceInvite(input: { workspaceId: string; role: WorkspaceRole; createdByUserId: string; expiresAt: number }): Promise<WorkspaceInviteRow>;
  consumeWorkspaceInvite(code: string, userId: string, now: number): Promise<WorkspaceInviteRow | null>;
  setMachineWorkspace(machineId: string, workspaceId: string): Promise<MachineRow | null>;
  listMachinesInWorkspace(workspaceId: string): Promise<MachineRow[]>;
  createAuthKey(input: {
    tokenHash: string;
    workspaceId: string;
    createdByUserId: string;
    role: WorkspaceRole;
    name: string;
    maxUses: number;
    expiresAt: number;
  }): Promise<AuthKeyRow>;
  findAuthKeyByHash(tokenHash: string): Promise<AuthKeyRow | null>;
  listAuthKeys(workspaceId: string): Promise<AuthKeyRow[]>;
  revokeAuthKey(id: string, now: number): Promise<AuthKeyRow | null>;
  incrementAuthKeyUses(id: string): Promise<AuthKeyRow | null>;
  createDeviceAuthRequest(input: {
    deviceCodeHash: string;
    userCode: string;
    deviceKind: string;
    devicePublicKey?: string;
    expiresAt: number;
  }): Promise<DeviceAuthRequestRow>;
  findDeviceAuthRequestByUserCode(userCode: string): Promise<DeviceAuthRequestRow | null>;
  findDeviceAuthRequestByCodeHash(deviceCodeHash: string): Promise<DeviceAuthRequestRow | null>;
  approveDeviceAuthRequest(id: string, userId: string, now: number): Promise<DeviceAuthRequestRow | null>;
  denyDeviceAuthRequest(id: string, now: number): Promise<DeviceAuthRequestRow | null>;
  consumeDeviceAuthRequest(id: string, now: number): Promise<DeviceAuthRequestRow | null>;
}

export class InMemoryRelayStore implements RelayStore {
  private static shareKey(machineId: string, userId: string): string {
    return `${machineId}\0${userId}`;
  }

  private static recoveryWrapKey(userId: string, deviceId: string): string {
    return `${userId}\0${deviceId}`;
  }

  private static chunkKey(archiveId: string, index: number): string {
    return `${archiveId}\0${index}`;
  }

  private static keyWrapKey(archiveId: string, keyId: number, recipient: string): string {
    return `${archiveId}\0${keyId}\0${recipient}`;
  }

  private static workspaceMemberKey(workspaceId: string, userId: string): string {
    return `${workspaceId}\0${userId}`;
  }

  private static projectMemberKey(projectId: string, userId: string): string {
    return `${projectId}\0${userId}`;
  }

  private readonly shares = new Map<string, ShareRow>();

  async upsertShare(machineId: string, userId: string, role: ShareRow["role"]): Promise<ShareRow> {
    const key = InMemoryRelayStore.shareKey(machineId, userId);
    const existing = this.shares.get(key);
    const row: ShareRow = existing ? { ...existing, role } : { machineId, userId, role, createdAt: Date.now() };
    this.shares.set(key, row);
    return { ...row };
  }

  async findShare(machineId: string, userId: string): Promise<ShareRow | null> {
    const row = this.shares.get(InMemoryRelayStore.shareKey(machineId, userId));
    return row ? { ...row } : null;
  }

  async deleteShare(machineId: string, userId: string): Promise<boolean> {
    return this.shares.delete(InMemoryRelayStore.shareKey(machineId, userId));
  }

  async listShares(machineId: string): Promise<ShareRow[]> {
    return [...this.shares.values()]
      .filter((row) => row.machineId === machineId)
      .map((row) => ({ ...row }));
  }

  async listSharesForUser(userId: string): Promise<ShareRow[]> {
    return [...this.shares.values()]
      .filter((row) => row.userId === userId)
      .map((row) => ({ ...row }));
  }
  async listUsers(): Promise<UserRow[]> {
    return [...this.users.values()].map((user) => this.copyUser(user));
  }

  async listUsersVisibleTo(userId: string): Promise<UserRow[]> {
    const mine = new Set(
      [...this.workspaceMembers.values()]
        .filter((row) => row.userId === userId)
        .map((row) => row.workspaceId),
    );
    const visible = new Set(
      [...this.workspaceMembers.values()]
        .filter((row) => mine.has(row.workspaceId))
        .map((row) => row.userId),
    );
    visible.add(userId);
    return [...this.users.values()]
      .filter((user) => visible.has(user.id))
      .map((user) => this.copyUser(user));
  }

  private readonly users = new Map<string, UserRow>();
  private readonly machines = new Map<string, MachineRow>();
  /**
   * F1 writer leases — the in-memory `MachineFence` table (go-services-migration
   * architecture §5, §10.1.2). Keyed by machine id, and sparse in the same way the table
   * is: a machine gets an entry when something first claims or refuses a lease for it, and
   * until then reads as the unclaimed fence.
   */
  private readonly fences = new Map<string, MachineFenceRow>();
  private readonly invites = new Map<string, InviteRow>();
  private readonly sessions = new Map<string, RegistrySession>();
  private readonly keyGrants = new Map<string, KeyGrant>();
  private readonly devices = new Map<string, DeviceRow>();
  private readonly recoveryWraps = new Map<string, UserRecoveryWrapRow>();
  private readonly recoveryShares = new Map<string, RecoveryShareRow>();
  private readonly orgRecoveryShares = new Map<string, OrgRecoveryShareRow>();
  private readonly archives = new Map<string, SessionArchiveRow>();
  private readonly archivesBySession = new Map<string, string>();
  private readonly archiveChunks = new Map<string, ArchiveChunkRow>();
  private readonly archiveKeyWraps = new Map<string, ArchiveKeyWrapRow>();
  private readonly emailVerifications = new Map<string, EmailVerificationRow>();
  private readonly refreshTokens = new Map<string, RefreshTokenRow>();
  private readonly workspaces = new Map<string, WorkspaceRow>();
  private readonly workspaceMembers = new Map<string, WorkspaceMemberRow>();
  private readonly workspaceProjects = new Map<string, WorkspaceProjectRow>();
  private readonly checkouts = new Map<string, WorkspaceProjectCheckoutRow>();
  private readonly projectMembers = new Map<string, WorkspaceProjectMemberRow>();
  private readonly workspaceInvites = new Map<string, WorkspaceInviteRow>();
  private readonly authKeys = new Map<string, AuthKeyRow>();
  private readonly deviceAuthRequests = new Map<string, DeviceAuthRequestRow>();

  private static grantKey(grant: Pick<KeyGrant, "machineId" | "scope" | "sessionId" | "granteeUserId" | "keyId">): string {
    // keyId is part of the identity: a rotation must add a grant, not replace the one
    // that still opens the grantee's older chunks.
    return [grant.machineId, grant.scope, grant.sessionId ?? "", grant.granteeUserId, grant.keyId ?? 0].join("\0");
  }

  private copyUser(user: UserRow): UserRow {
    const row = { ...user };
    const device = [...this.devices.values()].find((d) => d.userId === user.id && !d.revokedAt);
    if (device) {
      row.publicKey = device.publicKey;
    } else {
      delete row.publicKey;
    }
    return row;
  }

  async bootstrapAdmin(publicKey: string, displayName: string): Promise<UserRow | null> {
    if (this.users.size > 0) return null;

    const user: UserRow = {
      id: randomUUID(),
      displayName,
      isAdmin: true,
    };
    this.users.set(user.id, user);
    const device: DeviceRow = {
      id: randomUUID(),
      userId: user.id,
      publicKey,
      kind: "desktop",
      name: "legacy",
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    this.devices.set(device.id, device);
    return this.copyUser(user);
  }

  async findUserByPublicKey(publicKey: string): Promise<UserRow | null> {
    const device = [...this.devices.values()].find((d) => d.publicKey === publicKey && !d.revokedAt);
    if (!device) return null;
    const user = this.users.get(device.userId);
    return user ? this.copyUser(user) : null;
  }

  async findUserById(userId: string): Promise<UserRow | null> {
    const user = this.users.get(userId);
    return user ? this.copyUser(user) : null;
  }

  async findMachineByPublicKey(publicKey: string): Promise<MachineRow | null> {
    return [...this.machines.values()].find((machine) => machine.publicKey === publicKey) ?? null;
  }

  async findMachine(machineId: string): Promise<MachineRow | null> {
    const machine = this.machines.get(machineId);
    return machine ? { ...machine } : null;
  }

  async isAdmin(userId: string): Promise<boolean> {
    return this.users.get(userId)?.isAdmin ?? false;
  }

  async createUser(publicKey: string, displayName: string): Promise<UserRow> {
    const user: UserRow = {
      id: randomUUID(),
      displayName,
      isAdmin: false,
    };
    this.users.set(user.id, user);
    const device: DeviceRow = {
      id: randomUUID(),
      userId: user.id,
      publicKey,
      kind: "desktop",
      name: "legacy",
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    this.devices.set(device.id, device);
    return this.copyUser(user);
  }

  async findUserByEmail(email: string): Promise<UserRow | null> {
    const user = [...this.users.values()].find((u) => u.email === email);
    return user ? this.copyUser(user) : null;
  }

  async createUserWithPassword(input: { email: string; passwordHash: string; displayName: string; emailVerifiedAt?: number }): Promise<UserRow> {
    const user: UserRow = {
      id: randomUUID(), email: input.email, passwordHash: input.passwordHash,
      displayName: input.displayName,
      isAdmin: false, createdAt: Date.now(),
      ...(input.emailVerifiedAt !== undefined ? { emailVerifiedAt: input.emailVerifiedAt } : {}),
    };
    this.users.set(user.id, user);
    return this.copyUser(user);
  }

  async setUserEmailVerified(userId: string, now: number): Promise<UserRow | null> {
    const user = this.users.get(userId);
    if (!user) return null;
    user.emailVerifiedAt = now;
    return this.copyUser(user);
  }

  async createMachine(publicKey: string, name: string, ownerUserId: string, workspaceId?: string): Promise<MachineRow> {
    const machine: MachineRow = {
      id: randomUUID(),
      publicKey,
      name,
      ownerUserId,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      lastSeenAt: Date.now(),
    };
    this.machines.set(machine.id, machine);
    return { ...machine };
  }

  async createInvite(kind: InviteKind, createdByUserId: string, expiresAt: number): Promise<InviteRow> {
    let code = generateInviteCode();
    while (this.invites.has(code)) code = generateInviteCode();

    const invite: InviteRow = {
      code,
      kind,
      createdByUserId,
      expiresAt,
    };
    this.invites.set(invite.code, invite);
    return invite;
  }

  async consumeInvite(code: string, kind: InviteKind, now: number): Promise<InviteRow | null> {
    const invite = this.invites.get(code);
    if (!invite || invite.kind !== kind || invite.expiresAt <= now || invite.usedByPrincipalId) return null;

    // The actual principal id does not exist at consume time; audit sentinel, do not "fix" in Prisma.
    invite.usedByPrincipalId = "consumed";
    return invite;
  }

  async touchMachine(machineId: string, lastSeenAt: number): Promise<void> {
    const machine = this.machines.get(machineId);
    if (!machine) return;

    machine.lastSeenAt = lastSeenAt;
  }

  /**
   * Reads the fence for a machine without creating one, mirroring the table: null when no
   * such machine, and the unclaimed defaults when the machine exists but nothing has
   * claimed its lease. Callers that write use {@link upsertFenceRow}.
   */
  private fenceRow(machineId: string): MachineFenceRow | null {
    if (!this.machines.has(machineId)) return null;
    return this.fences.get(machineId) ?? { machineId, fenceEpoch: 0, conflictCount: 0 };
  }

  private upsertFenceRow(fence: MachineFenceRow): MachineFenceRow {
    this.fences.set(fence.machineId, fence);
    return fence;
  }

  async claimMachineFence(input: { machineId: string; fenceEpoch: number; writerId: string; now: number }): Promise<MachineFenceClaim | null> {
    const current = this.fenceRow(input.machineId);
    if (current === null) return null;
    const fence = this.upsertFenceRow(current);
    const outcome = decideFenceClaim(fence, input);
    if (outcome === "fenced") {
      fence.conflictCount += 1;
      fence.conflictAt = input.now;
      return { outcome, fence: { ...fence } };
    }
    const supersededWriterId = outcome === "claimed" && fence.writerId !== undefined && fence.writerId !== input.writerId
      ? fence.writerId
      : undefined;
    fence.fenceEpoch = input.fenceEpoch;
    fence.writerId = input.writerId;
    fence.claimedAt = input.now;
    return {
      outcome,
      fence: { ...fence },
      ...(supersededWriterId !== undefined ? { supersededWriterId } : {}),
    };
  }

  async getMachineFence(machineId: string): Promise<MachineFenceRow | null> {
    const fence = this.fenceRow(machineId);
    return fence === null ? null : { ...fence };
  }

  async recordMachineFenceConflict(machineId: string, now: number): Promise<MachineFenceRow | null> {
    const current = this.fenceRow(machineId);
    if (current === null) return null;
    const fence = this.upsertFenceRow(current);
    fence.conflictCount += 1;
    fence.conflictAt = now;
    return { ...fence };
  }

  async listMachines(): Promise<MachineRow[]> {
    return [...this.machines.values()].map((row) => ({ ...row }));
  }

  async upsertSession(session: RegistrySession): Promise<void> {
    this.sessions.set(session.sessionId, { ...session });
  }

  async removeSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }

  async findSession(sessionId: string): Promise<RegistrySession | null> {
    const session = this.sessions.get(sessionId);
    return session ? { ...session } : null;
  }

  async listSessions(machineId: string): Promise<RegistrySession[]> {
    return [...this.sessions.values()]
      .filter((session) => session.machineId === machineId)
      .map((row) => ({ ...row }));
  }

  async upsertKeyGrant(grant: KeyGrant): Promise<void> {
    this.keyGrants.set(InMemoryRelayStore.grantKey(grant), { ...grant });
  }

  async listKeyGrants(machineId: string, granteeUserId: string): Promise<KeyGrant[]> {
    return [...this.keyGrants.values()]
      .filter((grant) => grant.machineId === machineId && grant.granteeUserId === granteeUserId)
      .sort((a, b) => (a.keyId ?? 0) - (b.keyId ?? 0))
      .map((grant) => ({ ...grant }));
  }

  async createDevice(input: { userId: string; publicKey: string; kind: DeviceKind; name: string }): Promise<DeviceRow> {
    const row: DeviceRow = { id: randomUUID(), ...input, createdAt: Date.now(), lastSeenAt: Date.now() };
    this.devices.set(row.id, row);
    return { ...row };
  }

  async findDeviceByPublicKey(publicKey: string): Promise<DeviceRow | null> {
    const row = [...this.devices.values()].find((d) => d.publicKey === publicKey && !d.revokedAt);
    return row ? { ...row } : null;
  }

  async listDevices(userId: string): Promise<DeviceRow[]> {
    return [...this.devices.values()].filter((d) => d.userId === userId).map((d) => ({ ...d }));
  }

  async revokeDevice(deviceId: string, now: number): Promise<DeviceRow | null> {
    const row = this.devices.get(deviceId);
    if (!row) return null;
    row.revokedAt = now;
    return { ...row };
  }

  async setUserRecoveryKey(input: { userId: string; recoveryPublicKey: string; recoveryCodeWrap: string }): Promise<UserRow | null> {
    const user = this.users.get(input.userId) as (UserRow & { recoveryPublicKey?: string; recoveryCodeWrap?: string }) | undefined;
    if (!user) return null;
    user.recoveryPublicKey = input.recoveryPublicKey;
    user.recoveryCodeWrap = input.recoveryCodeWrap;
    return this.copyUser(user);
  }

  async getUserRecoveryKey(userId: string): Promise<{ recoveryPublicKey: string; recoveryCodeWrap: string } | null> {
    const user = this.users.get(userId) as (UserRow & { recoveryPublicKey?: string; recoveryCodeWrap?: string }) | undefined;
    if (!user || user.recoveryPublicKey === undefined || user.recoveryCodeWrap === undefined) return null;
    return { recoveryPublicKey: user.recoveryPublicKey, recoveryCodeWrap: user.recoveryCodeWrap };
  }

  async upsertUserRecoveryWrap(input: { userId: string; deviceId: string; boxed: string; nonce: string; senderPublicKey: string }): Promise<UserRecoveryWrapRow> {
    const key = InMemoryRelayStore.recoveryWrapKey(input.userId, input.deviceId);
    const existing = this.recoveryWraps.get(key);
    const row: UserRecoveryWrapRow = existing
      ? { ...existing, boxed: input.boxed, nonce: input.nonce, senderPublicKey: input.senderPublicKey }
      : { ...input, createdAt: Date.now() };
    this.recoveryWraps.set(key, row);
    return { ...row };
  }

  async findUserRecoveryWrap(userId: string, deviceId: string): Promise<UserRecoveryWrapRow | null> {
    const row = this.recoveryWraps.get(InMemoryRelayStore.recoveryWrapKey(userId, deviceId));
    return row ? { ...row } : null;
  }

  async listUserRecoveryWraps(userId: string): Promise<UserRecoveryWrapRow[]> {
    return [...this.recoveryWraps.values()].filter((r) => r.userId === userId).map((r) => ({ ...r }));
  }

  async createRecoveryShare(input: { userId: string; guardianDeviceId: string; threshold: number; totalShares: number; sealedShare: string; nonce: string; senderPublicKey: string }): Promise<RecoveryShareRow> {
    const row: RecoveryShareRow = { id: randomUUID(), ...input, createdAt: Date.now() };
    this.recoveryShares.set(row.id, row);
    return { ...row };
  }

  async replaceRecoveryShares(userId: string, shares: { guardianDeviceId: string; threshold: number; totalShares: number; sealedShare: string; nonce: string; senderPublicKey: string }[]): Promise<RecoveryShareRow[]> {
    for (const [id, share] of this.recoveryShares) {
      if (share.userId === userId) this.recoveryShares.delete(id);
    }
    const rows = shares.map((share) => {
      const row: RecoveryShareRow = { id: randomUUID(), userId, ...share, createdAt: Date.now() };
      this.recoveryShares.set(row.id, row);
      return { ...row };
    });
    return rows;
  }

  async listRecoveryShares(userId: string): Promise<RecoveryShareRow[]> {
    return [...this.recoveryShares.values()]
      .filter((share) => share.userId === userId)
      .map((share) => ({ ...share }));
  }

  async findRecoveryShareForDevice(userId: string, guardianDeviceId: string): Promise<RecoveryShareRow | null> {
    const row = [...this.recoveryShares.values()]
      .find((share) => share.userId === userId && share.guardianDeviceId === guardianDeviceId);
    return row ? { ...row } : null;
  }

  async deleteRecoveryShare(id: string): Promise<boolean> {
    return this.recoveryShares.delete(id);
  }

  async createOrgRecoveryShare(input: { workspaceId: string; adminDeviceId: string; threshold: number; totalShares: number; sealedShare: string; nonce: string; senderPublicKey: string }): Promise<OrgRecoveryShareRow> {
    const row: OrgRecoveryShareRow = { id: randomUUID(), ...input, createdAt: Date.now() };
    this.orgRecoveryShares.set(row.id, row);
    return { ...row };
  }

  async provisionOrgRecovery(input: {
    workspaceId: string;
    orgRecoveryPublicKey: string;
    shares: { adminDeviceId: string; threshold: number; totalShares: number; sealedShare: string; nonce: string; senderPublicKey: string }[];
  }): Promise<{ workspace: WorkspaceRow; shares: OrgRecoveryShareRow[] } | null> {
    const workspace = this.workspaces.get(input.workspaceId);
    if (!workspace) return null;
    workspace.recoveryMode = "org-key";
    workspace.orgRecoveryPublicKey = input.orgRecoveryPublicKey;
    // Superseded generations are kept: archives written under the previous org key are
    // still wrapped to it, and deleting its shares made them unrecoverable for good.
    // Shares for this generation are replaced, so re-running the ceremony is idempotent.
    for (const [id, share] of this.orgRecoveryShares) {
      if (share.workspaceId === input.workspaceId && share.orgRecoveryPublicKey === input.orgRecoveryPublicKey) {
        this.orgRecoveryShares.delete(id);
      }
    }
    const shares = input.shares.map((share) => {
      const row: OrgRecoveryShareRow = {
        id: randomUUID(), workspaceId: input.workspaceId,
        orgRecoveryPublicKey: input.orgRecoveryPublicKey,
        ...share, createdAt: Date.now(),
      };
      this.orgRecoveryShares.set(row.id, row);
      return { ...row };
    });
    return { workspace: { ...workspace }, shares };
  }

  async clearOrgRecovery(workspaceId: string): Promise<WorkspaceRow | null> {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return null;
    workspace.recoveryMode = "none";
    delete workspace.orgRecoveryPublicKey;
    for (const [id, share] of this.orgRecoveryShares) {
      if (share.workspaceId === workspaceId) this.orgRecoveryShares.delete(id);
    }
    return { ...workspace };
  }

  async listOrgRecoveryShares(workspaceId: string): Promise<OrgRecoveryShareRow[]> {
    return [...this.orgRecoveryShares.values()]
      .filter((share) => share.workspaceId === workspaceId)
      .map((share) => ({ ...share }));
  }

  async findOrgRecoveryShareForDevice(workspaceId: string, adminDeviceId: string): Promise<OrgRecoveryShareRow | null> {
    const row = [...this.orgRecoveryShares.values()]
      .find((share) => share.workspaceId === workspaceId && share.adminDeviceId === adminDeviceId);
    return row ? { ...row } : null;
  }

  async deleteOrgRecoveryShare(id: string): Promise<boolean> {
    return this.orgRecoveryShares.delete(id);
  }

  async updateWorkspaceArchiveSettings(input: {
    workspaceId: string;
    archiveEnabled?: boolean;
    archiveRetentionDays?: number;
    recoveryMode?: "none" | "guardians" | "org-key";
    orgRecoveryPublicKey?: string | null;
  }): Promise<WorkspaceRow | null> {
    const ws = this.workspaces.get(input.workspaceId);
    if (!ws) return null;
    if (input.archiveEnabled !== undefined) ws.archiveEnabled = input.archiveEnabled;
    if (input.archiveRetentionDays !== undefined) ws.archiveRetentionDays = input.archiveRetentionDays;
    if (input.recoveryMode !== undefined) ws.recoveryMode = input.recoveryMode;
    if (input.orgRecoveryPublicKey !== undefined) {
      if (input.orgRecoveryPublicKey === null) delete ws.orgRecoveryPublicKey;
      else ws.orgRecoveryPublicKey = input.orgRecoveryPublicKey;
    }
    return { ...ws };
  }

  async createSessionArchive(input: {
    sessionId: string;
    workspaceId: string;
    ownerUserId: string;
    machineId?: string;
    vendor: ArchiveVendor;
    parentSessionId?: string;
  }): Promise<SessionArchiveRow> {
    const existingId = this.archivesBySession.get(input.sessionId);
    if (existingId !== undefined) {
      return { ...this.archives.get(existingId)! };
    }
    const now = Date.now();
    const row: SessionArchiveRow = {
      id: randomUUID(),
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      ownerUserId: input.ownerUserId,
      ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
      vendor: input.vendor,
      status: "active",
      currentKeyId: 0,
      chunkCount: 0,
      totalBytes: 0,
      createdAt: now,
      updatedAt: now,
      ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
    };
    this.archives.set(row.id, row);
    this.archivesBySession.set(row.sessionId, row.id);
    return { ...row };
  }

  async findSessionArchive(sessionId: string): Promise<SessionArchiveRow | null> {
    const id = this.archivesBySession.get(sessionId);
    return id ? { ...this.archives.get(id)! } : null;
  }

  async findSessionArchiveById(archiveId: string): Promise<SessionArchiveRow | null> {
    const row = this.archives.get(archiveId);
    return row ? { ...row } : null;
  }

  async updateSessionArchiveStatus(archiveId: string, status: SessionArchiveStatus): Promise<SessionArchiveRow | null> {
    const row = this.archives.get(archiveId);
    if (!row) return null;
    row.status = status;
    row.updatedAt = Date.now();
    return { ...row };
  }

  async incrementArchiveKeyId(archiveId: string, operationId?: string): Promise<number | null> {
    const row = this.archives.get(archiveId);
    if (!row) return null;
    if (operationId !== undefined && row.lastRotationId === operationId) return row.currentKeyId;
    row.currentKeyId += 1;
    if (operationId !== undefined) row.lastRotationId = operationId;
    row.updatedAt = Date.now();
    return row.currentKeyId;
  }

  async listSessionArchivesByWorkspace(workspaceId: string): Promise<SessionArchiveRow[]> {
    return [...this.archives.values()]
      .filter((archive) => archive.workspaceId === workspaceId)
      .map((archive) => ({ ...archive }));
  }

  async deleteSessionArchive(archiveId: string): Promise<boolean> {
    const row = this.archives.get(archiveId);
    if (!row) return false;
    this.archives.delete(archiveId);
    this.archivesBySession.delete(row.sessionId);
    for (const key of [...this.archiveChunks.keys()]) {
      if (key.startsWith(`${archiveId}\0`)) this.archiveChunks.delete(key);
    }
    for (const key of [...this.archiveKeyWraps.keys()]) {
      if (key.startsWith(`${archiveId}\0`)) this.archiveKeyWraps.delete(key);
    }
    return true;
  }

  async registerArchiveChunk(input: {
    archiveId: string;
    index: number;
    keyId: number;
    objectKey: string;
    expectedKeyId?: number;
  }): Promise<ArchiveChunkRow | null> {
    const archive = this.archives.get(input.archiveId);
    if (input.expectedKeyId !== undefined && archive?.currentKeyId !== input.expectedKeyId) return null;
    const key = InMemoryRelayStore.chunkKey(input.archiveId, input.index);
    const existing = this.archiveChunks.get(key);
    if (existing) {
      // Confirmed chunks are immutable; an unconfirmed slot left by a predecessor is
      // re-stamped so the caller does not upload under a stale epoch/object key.
      if (existing.confirmed) return { ...existing };
      existing.keyId = input.keyId;
      existing.objectKey = input.objectKey;
      return { ...existing };
    }
    const row: ArchiveChunkRow = {
      archiveId: input.archiveId,
      index: input.index,
      keyId: input.keyId,
      objectKey: input.objectKey,
      nonce: "",
      size: 0,
      confirmed: false,
      createdAt: Date.now(),
    };
    this.archiveChunks.set(key, row);
    return { ...row };
  }

  async confirmArchiveChunk(input: {
    archiveId: string;
    index: number;
    nonce: string;
    size: number;
    expectedKeyId?: number;
  }): Promise<ArchiveChunkRow | null> {
    const key = InMemoryRelayStore.chunkKey(input.archiveId, input.index);
    const row = this.archiveChunks.get(key);
    if (!row) return null;
    if (row.confirmed) return { ...row };
    // Superseded registration: return the slot unchanged so the caller sees the
    // mismatch rather than attaching its nonce to another writer's ciphertext.
    if (input.expectedKeyId !== undefined && row.keyId !== input.expectedKeyId) return { ...row };
    row.nonce = input.nonce;
    row.size = input.size;
    row.confirmed = true;
    row.confirmedAt = Date.now();
    const archive = this.archives.get(input.archiveId);
    if (archive) {
      archive.chunkCount += 1;
      archive.totalBytes += input.size;
      archive.updatedAt = Date.now();
    }
    return { ...row };
  }

  async listArchiveChunks(archiveId: string): Promise<ArchiveChunkRow[]> {
    return [...this.archiveChunks.values()]
      .filter((chunk) => chunk.archiveId === archiveId)
      .sort((a, b) => a.keyId - b.keyId || a.index - b.index)
      .map((chunk) => ({ ...chunk }));
  }

  async listUnconfirmedChunksOlderThan(cutoffMs: number): Promise<ArchiveChunkRow[]> {
    return [...this.archiveChunks.values()]
      .filter((chunk) => !chunk.confirmed && chunk.createdAt < cutoffMs)
      .map((chunk) => ({ ...chunk }));
  }

  async deleteArchiveChunk(archiveId: string, index: number): Promise<boolean> {
    const key = InMemoryRelayStore.chunkKey(archiveId, index);
    return this.archiveChunks.delete(key);
  }

  async upsertArchiveKeyWrap(input: {
    archiveId: string;
    keyId: number;
    recipient: ArchiveKeyWrapRecipient;
    boxed: string;
    nonce: string;
    senderPublicKey: string;
  }): Promise<ArchiveKeyWrapRow> {
    const key = InMemoryRelayStore.keyWrapKey(input.archiveId, input.keyId, input.recipient);
    const existing = this.archiveKeyWraps.get(key);
    const row: ArchiveKeyWrapRow = existing
      ? { ...existing, boxed: input.boxed, nonce: input.nonce, senderPublicKey: input.senderPublicKey }
      : { ...input, createdAt: Date.now() };
    this.archiveKeyWraps.set(key, row);
    return { ...row };
  }

  async listArchiveKeyWraps(archiveId: string): Promise<ArchiveKeyWrapRow[]> {
    return [...this.archiveKeyWraps.values()]
      .filter((wrap) => wrap.archiveId === archiveId)
      .map((wrap) => ({ ...wrap }));
  }

  async findArchiveKeyWrap(archiveId: string, recipient: ArchiveKeyWrapRecipient, keyId: number): Promise<ArchiveKeyWrapRow | null> {
    const row = this.archiveKeyWraps.get(InMemoryRelayStore.keyWrapKey(archiveId, keyId, recipient));
    return row ? { ...row } : null;
  }

  async createEmailVerification(input: { tokenHash: string; userId: string; expiresAt: number }): Promise<EmailVerificationRow> {
    const row: EmailVerificationRow = { ...input };
    this.emailVerifications.set(row.tokenHash, row);
    return { ...row };
  }

  async consumeEmailVerification(tokenHash: string, now: number): Promise<EmailVerificationRow | null> {
    const row = this.emailVerifications.get(tokenHash);
    if (!row || row.consumedAt !== undefined || row.expiresAt <= now) return null;
    row.consumedAt = now;
    return { ...row };
  }

  async createRefreshToken(input: { tokenHash: string; userId: string; deviceId?: string; expiresAt: number }): Promise<RefreshTokenRow> {
    const row: RefreshTokenRow = { ...input, createdAt: Date.now() };
    this.refreshTokens.set(row.tokenHash, row);
    return { ...row };
  }

  async findRefreshToken(tokenHash: string): Promise<RefreshTokenRow | null> {
    const row = this.refreshTokens.get(tokenHash);
    return row ? { ...row } : null;
  }

  /** Claims the token for one caller: null means it was already spent. */
  async revokeRefreshToken(tokenHash: string, now: number): Promise<RefreshTokenRow | null> {
    const row = this.refreshTokens.get(tokenHash);
    if (!row || row.revokedAt !== undefined) return null;
    row.revokedAt = now;
    return { ...row };
  }

  async createWorkspace(input: { name: string; ownerUserId: string }): Promise<WorkspaceRow> {
    const now = Date.now();
    const workspace: WorkspaceRow = {
      id: randomUUID(),
      name: input.name,
      createdAt: now,
    };
    const member: WorkspaceMemberRow = {
      workspaceId: workspace.id,
      userId: input.ownerUserId,
      role: "owner",
      createdAt: now,
    };
    this.workspaces.set(workspace.id, workspace);
    this.workspaceMembers.set(InMemoryRelayStore.workspaceMemberKey(workspace.id, input.ownerUserId), member);
    return { ...workspace };
  }

  async findWorkspace(workspaceId: string): Promise<WorkspaceRow | null> {
    const row = this.workspaces.get(workspaceId);
    return row ? { ...row } : null;
  }

  async listWorkspacesWithArchiveRetention(): Promise<WorkspaceRow[]> {
    return [...this.workspaces.values()]
      .filter((ws) => (ws.archiveRetentionDays ?? 0) > 0)
      .map((ws) => ({ ...ws }));
  }

  async listWorkspacesForUser(userId: string): Promise<{ workspace: WorkspaceRow; role: WorkspaceRole }[]> {
    return [...this.workspaceMembers.values()].flatMap((member) => {
      if (member.userId !== userId) return [];
      const workspace = this.workspaces.get(member.workspaceId);
      return workspace ? [{ workspace: { ...workspace }, role: member.role }] : [];
    });
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<WorkspaceRow | null> {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return null;
    workspace.name = name;
    return { ...workspace };
  }

  async deleteWorkspace(workspaceId: string): Promise<boolean> {
    if (!this.workspaces.delete(workspaceId)) return false;

    for (const [key, member] of this.workspaceMembers) {
      if (member.workspaceId === workspaceId) this.workspaceMembers.delete(key);
    }
    for (const [key, invite] of this.workspaceInvites) {
      if (invite.workspaceId === workspaceId) this.workspaceInvites.delete(key);
    }
    const projectIds = new Set<string>();
    for (const [key, project] of this.workspaceProjects) {
      if (project.workspaceId === workspaceId) {
        projectIds.add(project.id);
        this.workspaceProjects.delete(key);
      }
    }
    for (const [key, member] of this.projectMembers) {
      if (projectIds.has(member.projectId)) this.projectMembers.delete(key);
    }
    for (const [key, checkout] of this.checkouts) {
      if (projectIds.has(checkout.projectId)) this.checkouts.delete(key);
    }
    for (const machine of this.machines.values()) {
      if (machine.workspaceId === workspaceId) delete machine.workspaceId;
    }
    return true;
  }

  async upsertWorkspaceMember(input: { workspaceId: string; userId: string; role: WorkspaceRole }): Promise<WorkspaceMemberRow> {
    const key = InMemoryRelayStore.workspaceMemberKey(input.workspaceId, input.userId);
    const existing = this.workspaceMembers.get(key);
    const row: WorkspaceMemberRow = existing
      ? { ...existing, role: input.role }
      : { ...input, createdAt: Date.now() };
    this.workspaceMembers.set(key, row);
    return { ...row };
  }

  async addWorkspaceMemberIfAbsent(input: { workspaceId: string; userId: string; role: WorkspaceRole }): Promise<WorkspaceMemberRow> {
    const key = InMemoryRelayStore.workspaceMemberKey(input.workspaceId, input.userId);
    const existing = this.workspaceMembers.get(key);
    if (existing) return { ...existing };
    const row: WorkspaceMemberRow = { ...input, createdAt: Date.now() };
    this.workspaceMembers.set(key, row);
    return { ...row };
  }

  async findWorkspaceMember(workspaceId: string, userId: string): Promise<WorkspaceMemberRow | null> {
    const row = this.workspaceMembers.get(InMemoryRelayStore.workspaceMemberKey(workspaceId, userId));
    return row ? { ...row } : null;
  }

  async listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMemberRow[]> {
    return [...this.workspaceMembers.values()]
      .filter((row) => row.workspaceId === workspaceId)
      .map((row) => ({ ...row }));
  }

  async removeWorkspaceMember(workspaceId: string, userId: string): Promise<boolean> {
    for (const project of this.workspaceProjects.values()) {
      if (project.workspaceId === workspaceId) {
        this.projectMembers.delete(InMemoryRelayStore.projectMemberKey(project.id, userId));
      }
    }
    return this.workspaceMembers.delete(InMemoryRelayStore.workspaceMemberKey(workspaceId, userId));
  }

  async createWorkspaceProject(input: { workspaceId: string; name: string }): Promise<WorkspaceProjectRow> {
    const row: WorkspaceProjectRow = {
      id: randomUUID(),
      workspaceId: input.workspaceId,
      name: input.name,
      createdAt: Date.now(),
    };
    this.workspaceProjects.set(row.id, row);
    return { ...row };
  }

  async findWorkspaceProject(projectId: string): Promise<WorkspaceProjectRow | null> {
    const row = this.workspaceProjects.get(projectId);
    return row ? { ...row } : null;
  }

  async listWorkspaceProjects(workspaceId: string): Promise<WorkspaceProjectRow[]> {
    return [...this.workspaceProjects.values()]
      .filter((row) => row.workspaceId === workspaceId)
      .map((row) => ({ ...row }));
  }

  async createCheckout(input: { projectId: string; machineId: string; path: string; daemonProjectId?: string }): Promise<WorkspaceProjectCheckoutRow> {
    const row: WorkspaceProjectCheckoutRow = {
      id: randomUUID(),
      projectId: input.projectId,
      machineId: input.machineId,
      path: input.path,
      ...(input.daemonProjectId !== undefined ? { daemonProjectId: input.daemonProjectId } : {}),
      createdAt: Date.now(),
    };
    this.checkouts.set(row.id, row);
    return { ...row };
  }

  async findCheckout(checkoutId: string): Promise<WorkspaceProjectCheckoutRow | null> {
    const row = this.checkouts.get(checkoutId);
    return row ? { ...row } : null;
  }

  async listCheckoutsForProject(projectId: string): Promise<WorkspaceProjectCheckoutRow[]> {
    return [...this.checkouts.values()]
      .filter((row) => row.projectId === projectId)
      .map((row) => ({ ...row }));
  }

  async listCheckoutsForUser(userId: string): Promise<{ checkout: WorkspaceProjectCheckoutRow; projectName: string; workspaceId: string }[]> {
    const workspaceIds = new Set(
      [...this.workspaceMembers.values()]
        .filter((member) => member.userId === userId)
        .map((member) => member.workspaceId),
    );
    return [...this.checkouts.values()].flatMap((checkout) => {
      const project = this.workspaceProjects.get(checkout.projectId);
      if (!project || !workspaceIds.has(project.workspaceId)) return [];
      return [{ checkout: { ...checkout }, projectName: project.name, workspaceId: project.workspaceId }];
    });
  }

  async deleteCheckout(checkoutId: string): Promise<WorkspaceProjectCheckoutRow | null> {
    const row = this.checkouts.get(checkoutId);
    if (!row) return null;
    this.checkouts.delete(checkoutId);
    return { ...row };
  }

  async setCheckoutDaemonProjectId(checkoutId: string, daemonProjectId: string): Promise<WorkspaceProjectCheckoutRow | null> {
    const row = this.checkouts.get(checkoutId);
    if (!row) return null;
    row.daemonProjectId = daemonProjectId;
    return { ...row };
  }

  async deleteWorkspaceProject(projectId: string): Promise<boolean> {
    if (!this.workspaceProjects.delete(projectId)) return false;
    for (const [key, member] of this.projectMembers) {
      if (member.projectId === projectId) this.projectMembers.delete(key);
    }
    for (const [key, checkout] of this.checkouts) {
      if (checkout.projectId === projectId) this.checkouts.delete(key);
    }
    return true;
  }

  async upsertProjectMember(input: { projectId: string; userId: string; role: WorkspaceRole }): Promise<WorkspaceProjectMemberRow> {
    const key = InMemoryRelayStore.projectMemberKey(input.projectId, input.userId);
    const row: WorkspaceProjectMemberRow = { ...input };
    this.projectMembers.set(key, row);
    return { ...row };
  }

  async findProjectMember(projectId: string, userId: string): Promise<WorkspaceProjectMemberRow | null> {
    const row = this.projectMembers.get(InMemoryRelayStore.projectMemberKey(projectId, userId));
    return row ? { ...row } : null;
  }

  async listProjectMembers(projectId: string): Promise<WorkspaceProjectMemberRow[]> {
    return [...this.projectMembers.values()]
      .filter((row) => row.projectId === projectId)
      .map((row) => ({ ...row }));
  }

  async removeProjectMember(projectId: string, userId: string): Promise<boolean> {
    return this.projectMembers.delete(InMemoryRelayStore.projectMemberKey(projectId, userId));
  }

  async createWorkspaceInvite(input: { workspaceId: string; role: WorkspaceRole; createdByUserId: string; expiresAt: number }): Promise<WorkspaceInviteRow> {
    let code = generateInviteCode();
    while (this.workspaceInvites.has(code)) code = generateInviteCode();

    const row: WorkspaceInviteRow = {
      code,
      workspaceId: input.workspaceId,
      role: input.role,
      createdByUserId: input.createdByUserId,
      expiresAt: input.expiresAt,
      createdAt: Date.now(),
    };
    this.workspaceInvites.set(row.code, row);
    return { ...row };
  }

  async consumeWorkspaceInvite(code: string, userId: string, now: number): Promise<WorkspaceInviteRow | null> {
    const invite = this.workspaceInvites.get(code);
    if (!invite || invite.usedByUserId !== undefined || invite.expiresAt <= now) return null;
    // Refused before the invite is marked used, so a row that can never be redeemed is not also
    // silently burned. See `isRedeemableRole`.
    if (!isRedeemableRole(invite.role)) return null;

    invite.usedByUserId = userId;
    await this.addWorkspaceMemberIfAbsent({ workspaceId: invite.workspaceId, userId, role: invite.role });
    return { ...invite };
  }

  async setMachineWorkspace(machineId: string, workspaceId: string): Promise<MachineRow | null> {
    const machine = this.machines.get(machineId);
    if (!machine) return null;
    machine.workspaceId = workspaceId;
    return { ...machine };
  }

  async listMachinesInWorkspace(workspaceId: string): Promise<MachineRow[]> {
    return [...this.machines.values()]
      .filter((row) => row.workspaceId === workspaceId)
      .map((row) => ({ ...row }));
  }

  async createAuthKey(input: {
    tokenHash: string;
    workspaceId: string;
    createdByUserId: string;
    role: WorkspaceRole;
    name: string;
    maxUses: number;
    expiresAt: number;
  }): Promise<AuthKeyRow> {
    const row: AuthKeyRow = {
      id: randomUUID(),
      tokenHash: input.tokenHash,
      workspaceId: input.workspaceId,
      createdByUserId: input.createdByUserId,
      role: input.role,
      name: input.name,
      maxUses: input.maxUses,
      uses: 0,
      expiresAt: input.expiresAt,
      createdAt: Date.now(),
    };
    this.authKeys.set(row.id, row);
    return { ...row };
  }

  async findAuthKeyByHash(tokenHash: string): Promise<AuthKeyRow | null> {
    const row = [...this.authKeys.values()].find((authKey) => authKey.tokenHash === tokenHash);
    return row ? { ...row } : null;
  }

  async listAuthKeys(workspaceId: string): Promise<AuthKeyRow[]> {
    return [...this.authKeys.values()]
      .filter((row) => row.workspaceId === workspaceId)
      .map((row) => ({ ...row }));
  }

  async revokeAuthKey(id: string, now: number): Promise<AuthKeyRow | null> {
    const row = this.authKeys.get(id);
    if (!row) return null;
    row.revokedAt = now;
    return { ...row };
  }

  async incrementAuthKeyUses(id: string): Promise<AuthKeyRow | null> {
    const row = this.authKeys.get(id);
    if (
      !row
      || row.revokedAt !== undefined
      || row.expiresAt <= Date.now()
      || (row.maxUses !== 0 && row.uses >= row.maxUses)
    ) {
      return null;
    }

    row.uses += 1;
    return { ...row };
  }

  async createDeviceAuthRequest(input: {
    deviceCodeHash: string;
    userCode: string;
    deviceKind: string;
    devicePublicKey?: string;
    expiresAt: number;
  }): Promise<DeviceAuthRequestRow> {
    const row: DeviceAuthRequestRow = {
      id: randomUUID(),
      deviceCodeHash: input.deviceCodeHash,
      userCode: input.userCode,
      status: "pending",
      deviceKind: input.deviceKind,
      ...(input.devicePublicKey !== undefined ? { devicePublicKey: input.devicePublicKey } : {}),
      expiresAt: input.expiresAt,
      createdAt: Date.now(),
    };
    this.deviceAuthRequests.set(row.id, row);
    return { ...row };
  }

  async findDeviceAuthRequestByUserCode(userCode: string): Promise<DeviceAuthRequestRow | null> {
    const row = [...this.deviceAuthRequests.values()].find((request) => request.userCode === userCode);
    return row ? { ...row } : null;
  }

  async findDeviceAuthRequestByCodeHash(deviceCodeHash: string): Promise<DeviceAuthRequestRow | null> {
    const row = [...this.deviceAuthRequests.values()].find((request) => request.deviceCodeHash === deviceCodeHash);
    return row ? { ...row } : null;
  }

  async approveDeviceAuthRequest(id: string, userId: string, now: number): Promise<DeviceAuthRequestRow | null> {
    const row = this.deviceAuthRequests.get(id);
    if (!row || row.expiresAt <= now || row.status !== "pending") return null;
    row.status = "approved";
    row.userId = userId;
    return { ...row };
  }

  async denyDeviceAuthRequest(id: string, now: number): Promise<DeviceAuthRequestRow | null> {
    const row = this.deviceAuthRequests.get(id);
    if (!row || row.expiresAt <= now || row.status !== "pending") return null;
    row.status = "denied";
    return { ...row };
  }

  async consumeDeviceAuthRequest(id: string, now: number): Promise<DeviceAuthRequestRow | null> {
    const row = this.deviceAuthRequests.get(id);
    if (!row || row.expiresAt <= now || row.status !== "approved") return null;
    row.status = "consumed";
    return { ...row };
  }
}

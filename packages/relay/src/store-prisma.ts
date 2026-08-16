import { Prisma, PrismaClient } from "@prisma/client";
import type { KeyGrant, RegistrySession } from "@cadre/protocol";
import { generateInviteCode } from "./crypto.js";
import { decideFenceClaim } from "./fence.js";
import { isRedeemableRole } from "./store.js";
import {
  assertIdentityWriterGeneration,
  DEFAULT_IDENTITY_CLAIM,
  identityAssertion,
  type IdentityWriterClaim,
} from "./writer-generation.js";
import type {
  ArchiveChunkRow,
  ArchiveKeyWrapRecipient,
  ArchiveKeyWrapRow,
  ArchiveVendor,
  AuthKeyRow,
  DeviceKind,
  DeviceAuthRequestRow,
  DeviceAuthStatus,
  DeviceRow,
  EmailVerificationRow,
  InviteRow,
  MachineFenceClaim,
  MachineFenceRow,
  MachineRow,
  OrgRecoveryShareRow,
  RecoveryShareRow,
  RefreshTokenRow,
  RelayStore,
  SessionArchiveRow,
  SessionArchiveStatus,
  ShareRow,
  UserRecoveryWrapRow,
  UserRow,
  WorkspaceInviteRow,
  WorkspaceProjectCheckoutRow,
  WorkspaceMemberRow,
  WorkspaceProjectMemberRow,
  WorkspaceProjectRow,
  WorkspaceRole,
  WorkspaceRow,
} from "./store.js";

type PrismaUserRow = {
  id: string;
  displayName: string;
  isAdmin: boolean;
  email: string | null;
  passwordHash: string | null;
  emailVerifiedAt: Date | null;
  recoveryPublicKey: string | null;
  recoveryCodeWrap: string | null;
  createdAt: Date;
  devices?: {
    publicKey: string;
    revokedAt: Date | null;
    createdAt: Date;
  }[];
};

type PrismaMachineRow = {
  id: string;
  publicKey: string;
  name: string;
  ownerUserId: string;
  workspaceId: string | null;
  lastSeenAt: Date;
};

type PrismaInviteRow = {
  code: string;
  kind: string;
  createdByUserId: string;
  expiresAt: Date;
  usedByPrincipalId: string | null;
};

type PrismaSessionRow = {
  id: string;
  machineId: string;
  state: string;
  status: string;
  encryptedMeta: string;
  updatedAt: Date;
};

const INVITE_CODE_ATTEMPTS = 5;
const TRANSACTION_ATTEMPTS = 5;

function toUser(user: PrismaUserRow): UserRow {
  const row: UserRow = {
    id: user.id,
    displayName: user.displayName,
    isAdmin: user.isAdmin,
    createdAt: user.createdAt.getTime(),
  };

  if (user.email !== null) {
    row.email = user.email;
  }
  if (user.passwordHash !== null) {
    row.passwordHash = user.passwordHash;
  }
  if (user.emailVerifiedAt !== null) {
    row.emailVerifiedAt = user.emailVerifiedAt.getTime();
  }
  if (user.recoveryPublicKey !== null) row.recoveryPublicKey = user.recoveryPublicKey;
  if (user.recoveryCodeWrap !== null) row.recoveryCodeWrap = user.recoveryCodeWrap;
  const device = user.devices?.find((d) => d.revokedAt === null);
  if (device) {
    row.publicKey = device.publicKey;
  }

  return row;
}

function toMachine(machine: PrismaMachineRow): MachineRow {
  const row: MachineRow = {
    id: machine.id,
    publicKey: machine.publicKey,
    name: machine.name,
    ownerUserId: machine.ownerUserId,
    lastSeenAt: machine.lastSeenAt.getTime(),
  };

  if (machine.workspaceId !== null) {
    row.workspaceId = machine.workspaceId;
  }

  return row;
}

const FENCE_SELECT = {
  fenceEpoch: true,
  fenceWriterId: true,
  fenceClaimedAt: true,
  fenceConflictCount: true,
  fenceConflictAt: true,
} as const;

type PrismaFenceRow = {
  fenceEpoch: number;
  fenceWriterId: string | null;
  fenceClaimedAt: Date | null;
  fenceConflictCount: number;
  fenceConflictAt: Date | null;
};

/**
 * A machine with no `MachineFence` row: no daemon has ever claimed its lease. Reads as the
 * column defaults the fence carried before the split, so "no row yet" and "a row nobody has
 * claimed" are indistinguishable to every caller — including `decideFenceClaim`, for which
 * epoch 0 with no writer id is the sentinel that admits the first claim.
 */
const UNCLAIMED_FENCE: PrismaFenceRow = {
  fenceEpoch: 0,
  fenceWriterId: null,
  fenceClaimedAt: null,
  fenceConflictCount: 0,
  fenceConflictAt: null,
};

function toFence(machineId: string, row: PrismaFenceRow): MachineFenceRow {
  const fence: MachineFenceRow = {
    machineId,
    fenceEpoch: row.fenceEpoch,
    conflictCount: row.fenceConflictCount,
  };
  if (row.fenceWriterId !== null) fence.writerId = row.fenceWriterId;
  if (row.fenceClaimedAt !== null) fence.claimedAt = row.fenceClaimedAt.getTime();
  if (row.fenceConflictAt !== null) fence.conflictAt = row.fenceConflictAt.getTime();
  return fence;
}

function toInviteKind(kind: string): InviteRow["kind"] {
  if (kind === "user" || kind === "machine") {
    return kind;
  }
  throw new Error(`Invalid invite kind: ${kind}`);
}

function toInvite(invite: PrismaInviteRow): InviteRow {
  const row: InviteRow = {
    code: invite.code,
    kind: toInviteKind(invite.kind),
    createdByUserId: invite.createdByUserId,
    expiresAt: invite.expiresAt.getTime(),
  };

  if (invite.usedByPrincipalId !== null) {
    row.usedByPrincipalId = invite.usedByPrincipalId;
  }

  return row;
}

function toSessionState(value: string): RegistrySession["state"] {
  if (value === "dead" || value === "alive" || value === "occupied") {
    return value;
  }
  // A row written before the liveness model, or by a peer this relay does not understand. Mapped
  // rather than thrown, and mapped to the *cautious* value: the alternative is a 500 on a roster
  // read, and the alternative default would tell a client it may write to a machine that has said
  // nothing about what is running there.
  if (value === "human-started") return "occupied";
  if (value === "app-managed") return "alive";
  return "occupied";
}

function toSessionStatus(value: string): RegistrySession["status"] {
  if (value === "running" || value === "ended" || value === "error") {
    return value;
  }
  throw new Error(`Invalid session status: ${value}`);
}

function toSession(session: PrismaSessionRow): RegistrySession {
  return {
    sessionId: session.id,
    machineId: session.machineId,
    state: toSessionState(session.state),
    status: toSessionStatus(session.status),
    encryptedMeta: session.encryptedMeta,
    updatedAt: session.updatedAt.toISOString(),
  };
}

function isPrismaKnownRequestError(
  error: unknown,
  code: string,
): error is Prisma.PrismaClientKnownRequestError {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === code
  );
}

type PrismaShareRow = {
  machineId: string;
  userId: string;
  role: string;
  createdAt: Date;
};

function toShareRole(role: string): ShareRow["role"] {
  if (role !== "collaborator" && role !== "observer") {
    throw new Error(`unknown share role: ${role}`);
  }
  return role;
}

function toShare(row: PrismaShareRow): ShareRow {
  return {
    machineId: row.machineId,
    userId: row.userId,
    role: toShareRole(row.role),
    createdAt: row.createdAt.getTime(),
  };
}

type PrismaDeviceRow = {
  id: string;
  userId: string;
  publicKey: string;
  kind: string;
  name: string;
  createdAt: Date;
  lastSeenAt: Date;
  revokedAt: Date | null;
};

function toDeviceKind(kind: string): DeviceKind {
  if (kind !== "cli" && kind !== "desktop" && kind !== "web") {
    throw new Error(`unknown device kind: ${kind}`);
  }
  return kind;
}

function toDevice(row: PrismaDeviceRow): DeviceRow {
  const device: DeviceRow = {
    id: row.id,
    userId: row.userId,
    publicKey: row.publicKey,
    kind: toDeviceKind(row.kind),
    name: row.name,
    createdAt: row.createdAt.getTime(),
    lastSeenAt: row.lastSeenAt.getTime(),
  };

  if (row.revokedAt !== null) {
    device.revokedAt = row.revokedAt.getTime();
  }

  return device;
}

type PrismaUserRecoveryWrapRow = { userId: string; deviceId: string; boxed: string; nonce: string; senderPublicKey: string; createdAt: Date };
function toUserRecoveryWrap(row: PrismaUserRecoveryWrapRow): UserRecoveryWrapRow {
  return { userId: row.userId, deviceId: row.deviceId, boxed: row.boxed, nonce: row.nonce, senderPublicKey: row.senderPublicKey, createdAt: row.createdAt.getTime() };
}

type PrismaRecoveryShareRow = {
  id: string;
  userId: string;
  guardianDeviceId: string;
  threshold: number;
  totalShares: number;
  sealedShare: string;
  nonce: string;
  senderPublicKey: string;
  createdAt: Date;
};

function toRecoveryShare(row: PrismaRecoveryShareRow): RecoveryShareRow {
  return {
    id: row.id,
    userId: row.userId,
    guardianDeviceId: row.guardianDeviceId,
    threshold: row.threshold,
    totalShares: row.totalShares,
    sealedShare: row.sealedShare,
    nonce: row.nonce,
    senderPublicKey: row.senderPublicKey,
    createdAt: row.createdAt.getTime(),
  };
}

type PrismaOrgRecoveryShareRow = {
  id: string;
  workspaceId: string;
  orgRecoveryPublicKey: string | null;
  adminDeviceId: string;
  threshold: number;
  totalShares: number;
  sealedShare: string;
  nonce: string;
  senderPublicKey: string;
  createdAt: Date;
};

function toOrgRecoveryShare(row: PrismaOrgRecoveryShareRow): OrgRecoveryShareRow {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.orgRecoveryPublicKey !== null ? { orgRecoveryPublicKey: row.orgRecoveryPublicKey } : {}),
    adminDeviceId: row.adminDeviceId,
    threshold: row.threshold,
    totalShares: row.totalShares,
    sealedShare: row.sealedShare,
    nonce: row.nonce,
    senderPublicKey: row.senderPublicKey,
    createdAt: row.createdAt.getTime(),
  };
}

type PrismaSessionArchiveRow = {
  id: string;
  sessionId: string;
  workspaceId: string;
  ownerUserId: string;
  machineId: string | null;
  vendor: string;
  status: string;
  currentKeyId: number;
  chunkCount: number;
  totalBytes: bigint;
  parentSessionId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function toSessionArchive(row: PrismaSessionArchiveRow): SessionArchiveRow {
  const archive: SessionArchiveRow = {
    id: row.id,
    sessionId: row.sessionId,
    workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId,
    vendor: row.vendor as ArchiveVendor,
    status: row.status as SessionArchiveStatus,
    currentKeyId: row.currentKeyId,
    chunkCount: row.chunkCount,
    totalBytes: Number(row.totalBytes),
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
  if (row.machineId !== null) archive.machineId = row.machineId;
  if (row.parentSessionId !== null) archive.parentSessionId = row.parentSessionId;
  return archive;
}

type PrismaArchiveChunkRow = {
  archiveId: string;
  index: number;
  keyId: number;
  objectKey: string;
  nonce: string;
  size: number;
  confirmed: boolean;
  createdAt: Date;
  confirmedAt: Date | null;
};

function toArchiveChunk(row: PrismaArchiveChunkRow): ArchiveChunkRow {
  const chunk: ArchiveChunkRow = {
    archiveId: row.archiveId,
    index: row.index,
    keyId: row.keyId,
    objectKey: row.objectKey,
    nonce: row.nonce,
    size: row.size,
    confirmed: row.confirmed,
    createdAt: row.createdAt.getTime(),
  };
  if (row.confirmedAt !== null) chunk.confirmedAt = row.confirmedAt.getTime();
  return chunk;
}

type PrismaArchiveKeyWrapRow = {
  archiveId: string;
  keyId: number;
  recipient: string;
  boxed: string;
  nonce: string;
  senderPublicKey: string;
  createdAt: Date;
};

function toArchiveKeyWrap(row: PrismaArchiveKeyWrapRow): ArchiveKeyWrapRow {
  return {
    archiveId: row.archiveId,
    keyId: row.keyId,
    recipient: row.recipient as ArchiveKeyWrapRecipient,
    boxed: row.boxed,
    nonce: row.nonce,
    senderPublicKey: row.senderPublicKey,
    createdAt: row.createdAt.getTime(),
  };
}

type PrismaEmailVerificationRow = {
  tokenHash: string;
  userId: string;
  expiresAt: Date;
  consumedAt: Date | null;
};

function toEmailVerification(row: PrismaEmailVerificationRow): EmailVerificationRow {
  const verification: EmailVerificationRow = {
    tokenHash: row.tokenHash,
    userId: row.userId,
    expiresAt: row.expiresAt.getTime(),
  };

  if (row.consumedAt !== null) {
    verification.consumedAt = row.consumedAt.getTime();
  }

  return verification;
}

type PrismaRefreshTokenRow = {
  tokenHash: string;
  userId: string;
  deviceId: string | null;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
};

function toRefreshToken(row: PrismaRefreshTokenRow): RefreshTokenRow {
  const token: RefreshTokenRow = {
    tokenHash: row.tokenHash,
    userId: row.userId,
    expiresAt: row.expiresAt.getTime(),
    createdAt: row.createdAt.getTime(),
  };

  if (row.deviceId !== null) {
    token.deviceId = row.deviceId;
  }
  if (row.revokedAt !== null) {
    token.revokedAt = row.revokedAt.getTime();
  }

  return token;
}

type PrismaWorkspaceRow = {
  id: string;
  name: string;
  createdAt: Date;
  archiveEnabled: boolean;
  archiveRetentionDays: number;
  recoveryMode: string;
  orgRecoveryPublicKey: string | null;
};

function toWorkspace(row: PrismaWorkspaceRow): WorkspaceRow {
  const workspace: WorkspaceRow = {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt.getTime(),
    archiveEnabled: row.archiveEnabled,
    archiveRetentionDays: row.archiveRetentionDays,
    recoveryMode: row.recoveryMode as WorkspaceRow["recoveryMode"],
  };
  if (row.orgRecoveryPublicKey !== null) {
    workspace.orgRecoveryPublicKey = row.orgRecoveryPublicKey;
  }
  return workspace;
}

type PrismaWorkspaceMemberRow = {
  workspaceId: string;
  userId: string;
  role: string;
  createdAt: Date;
};

function toWorkspaceRole(role: string): WorkspaceRole {
  if (role !== "owner" && role !== "admin" && role !== "member" && role !== "viewer") {
    throw new Error(`unknown workspace role: ${role}`);
  }
  return role;
}

function toWorkspaceMember(row: PrismaWorkspaceMemberRow): WorkspaceMemberRow {
  return {
    workspaceId: row.workspaceId,
    userId: row.userId,
    role: toWorkspaceRole(row.role),
    createdAt: row.createdAt.getTime(),
  };
}

type PrismaWorkspaceProjectRow = {
  id: string;
  workspaceId: string;
  name: string;
  createdAt: Date;
};

function toWorkspaceProject(row: PrismaWorkspaceProjectRow): WorkspaceProjectRow {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    createdAt: row.createdAt.getTime(),
  };
}

type PrismaWorkspaceProjectCheckoutRow = {
  id: string;
  projectId: string;
  machineId: string;
  path: string;
  daemonProjectId: string | null;
  createdAt: Date;
};

function toWorkspaceProjectCheckout(row: PrismaWorkspaceProjectCheckoutRow): WorkspaceProjectCheckoutRow {
  const checkout: WorkspaceProjectCheckoutRow = {
    id: row.id,
    projectId: row.projectId,
    machineId: row.machineId,
    path: row.path,
    createdAt: row.createdAt.getTime(),
  };

  if (row.daemonProjectId !== null) {
    checkout.daemonProjectId = row.daemonProjectId;
  }

  return checkout;
}

type PrismaWorkspaceProjectMemberRow = {
  projectId: string;
  userId: string;
  role: string;
};

function toWorkspaceProjectMember(row: PrismaWorkspaceProjectMemberRow): WorkspaceProjectMemberRow {
  return {
    projectId: row.projectId,
    userId: row.userId,
    role: toWorkspaceRole(row.role),
  };
}

type PrismaWorkspaceInviteRow = {
  code: string;
  workspaceId: string;
  role: string;
  createdByUserId: string;
  expiresAt: Date;
  usedByUserId: string | null;
  createdAt: Date;
};

function toWorkspaceInvite(row: PrismaWorkspaceInviteRow): WorkspaceInviteRow {
  const invite: WorkspaceInviteRow = {
    code: row.code,
    workspaceId: row.workspaceId,
    role: toWorkspaceRole(row.role),
    createdByUserId: row.createdByUserId,
    expiresAt: row.expiresAt.getTime(),
    createdAt: row.createdAt.getTime(),
  };

  if (row.usedByUserId !== null) {
    invite.usedByUserId = row.usedByUserId;
  }

  return invite;
}

type PrismaAuthKeyRow = {
  id: string;
  tokenHash: string;
  workspaceId: string;
  createdByUserId: string;
  role: string;
  name: string;
  maxUses: number;
  uses: number;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
};

function toAuthKey(row: PrismaAuthKeyRow): AuthKeyRow {
  const authKey: AuthKeyRow = {
    id: row.id,
    tokenHash: row.tokenHash,
    workspaceId: row.workspaceId,
    createdByUserId: row.createdByUserId,
    role: toWorkspaceRole(row.role),
    name: row.name,
    maxUses: row.maxUses,
    uses: row.uses,
    expiresAt: row.expiresAt.getTime(),
    createdAt: row.createdAt.getTime(),
  };

  if (row.revokedAt !== null) {
    authKey.revokedAt = row.revokedAt.getTime();
  }

  return authKey;
}

type PrismaDeviceAuthRequestRow = {
  id: string;
  deviceCodeHash: string;
  userCode: string;
  status: string;
  deviceKind: string;
  devicePublicKey: string | null;
  userId: string | null;
  expiresAt: Date;
  createdAt: Date;
};

function toDeviceAuthStatus(status: string): DeviceAuthStatus {
  if (status !== "pending" && status !== "approved" && status !== "denied" && status !== "consumed") {
    throw new Error(`unknown device auth status: ${status}`);
  }
  return status;
}

function toDeviceAuthRequest(row: PrismaDeviceAuthRequestRow): DeviceAuthRequestRow {
  const request: DeviceAuthRequestRow = {
    id: row.id,
    deviceCodeHash: row.deviceCodeHash,
    userCode: row.userCode,
    status: toDeviceAuthStatus(row.status),
    deviceKind: row.deviceKind,
    expiresAt: row.expiresAt.getTime(),
    createdAt: row.createdAt.getTime(),
  };

  if (row.devicePublicKey !== null) {
    request.devicePublicKey = row.devicePublicKey;
  }
  if (row.userId !== null) {
    request.userId = row.userId;
  }

  return request;
}

export class PrismaRelayStore implements RelayStore {
  async upsertShare(machineId: string, userId: string, role: ShareRow["role"]): Promise<ShareRow> {
    return toShare(await this.prisma.share.upsert({
      where: { machineId_userId: { machineId, userId } },
      create: { machineId, userId, role },
      update: { role },
    }));
  }

  async findShare(machineId: string, userId: string): Promise<ShareRow | null> {
    const row = await this.prisma.share.findUnique({ where: { machineId_userId: { machineId, userId } } });
    return row ? toShare(row) : null;
  }

  async deleteShare(machineId: string, userId: string): Promise<boolean> {
    // `deleteMany` rather than `delete`: the compound unique makes them equivalent for a row that
    // exists, and this one answers "nothing to delete" with a count instead of throwing P2025.
    const { count } = await this.prisma.share.deleteMany({ where: { machineId, userId } });
    return count > 0;
  }

  async listShares(machineId: string): Promise<ShareRow[]> {
    return (await this.prisma.share.findMany({ where: { machineId } })).map(toShare);
  }

  async listSharesForUser(userId: string): Promise<ShareRow[]> {
    return (await this.prisma.share.findMany({ where: { userId } })).map(toShare);
  }
  async listUsers(): Promise<UserRow[]> {
    return (await this.prisma.user.findMany({
      include: { devices: { where: { revokedAt: null }, orderBy: { createdAt: "asc" }, take: 1 } },
      orderBy: { createdAt: "asc" },
    })).map(toUser);
  }

  async listUsersVisibleTo(userId: string): Promise<UserRow[]> {
    // One query, not two: the caller's workspaces are a subquery rather than a round trip whose
    // result is then spliced into an `in` list. `listWorkspaceMembers` is the shape that taught
    // this -- see spec §8 on not inheriting the relay's N+1 reads.
    return (await this.prisma.user.findMany({
      where: {
        OR: [
          { id: userId },
          { workspaceMembers: { some: { workspace: { members: { some: { userId } } } } } },
        ],
      },
      include: { devices: { where: { revokedAt: null }, orderBy: { createdAt: "asc" }, take: 1 } },
      orderBy: { createdAt: "asc" },
    })).map(toUser);
  }

  /**
   * The statement every identity write asserts, built once so an unusable schema name or
   * generation fails a boot rather than a request. See writer-generation.ts.
   */
  private readonly identityAssertionSql: string;
  private readonly identityWriterSchema: string;

  constructor(
    private readonly prisma: PrismaClient,
    identityWriter: IdentityWriterClaim = DEFAULT_IDENTITY_CLAIM,
  ) {
    this.identityAssertionSql = identityAssertion(identityWriter);
    this.identityWriterSchema = identityWriter.schema;
  }

  /**
   * Runs one identity-table write inside a transaction that has asserted the writer generation
   * (§10.1). **Every** write to `User`, `Device`, `RefreshToken`, `UserRecoveryWrap`,
   * `RecoveryShare` and `OrgRecoveryShare` goes through here; a site that does not is a hole in
   * the fence, and a hole in the fence is invisible until a cutover.
   *
   * # Why the assertion is inside the transaction, and what that costs
   *
   * Six of these writes were already transactional and pay nothing but one extra statement. The
   * other eleven were single statements with no transaction at all, and wrapping them is the
   * cost of this feature: measured against a loopback Postgres 17.10, `user.create` goes from
   * **1.40 ms to 3.51 ms** — 1.2 ms of that is the BEGIN/COMMIT round trips and 0.9 ms is the
   * assertion itself.
   *
   * The alternative was not cheaper for the reason one would expect. Prisma's batch form,
   * `$transaction([assert, write])`, measured 3.21 ms — 0.3 ms better, because it still opens a
   * transaction and the round trips are most of the cost. Paying 0.3 ms for one uniform shape
   * across all seventeen call sites is worth it: with two shapes, "did this site assert?" is a
   * question a reader has to answer twice.
   *
   * Not wrapping them was never an option. An assertion outside the write's transaction is a
   * *pre-check*: the two run on different pooled connections, a cutover can commit between them,
   * and the stale write commits after it. That is the exact race §10.1 exists to prevent, and it
   * is indistinguishable from a correct implementation on every test that does not race a bump —
   * which is why `holds the generation for the whole write transaction` exists.
   *
   * These are account-lifecycle writes — register, login, device enrolment, token refresh,
   * recovery provisioning — not per-message traffic, so 2 ms is not a budget anyone is spending.
   *
   * # What a cutover looks like from in here
   *
   * The share lock is held for the whole write, so during the seconds a bump is waiting on
   * in-flight writers, identity writes that start behind it queue on the row rather than
   * proceeding. That is §10.1's drain, enforced rather than timed: they wait, the bump lands,
   * and the ones that were queued are then refused — which is the right answer, since by then
   * they are not the writer. A write that waits longer than Prisma's transaction timeout fails
   * instead, and fails having written nothing.
   */
  private async identityWrite<T>(
    write: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { isolationLevel?: Prisma.TransactionIsolationLevel },
  ): Promise<T> {
    return await this.prisma.$transaction(async (tx) => {
      // `tx`, never `this.prisma`. Passing the client here is the mutation that turns this into
      // a pre-check, and it type-checks.
      await assertIdentityWriterGeneration(tx, this.identityAssertionSql, this.identityWriterSchema);
      return await write(tx);
    }, options);
  }

  async bootstrapAdmin(
    publicKey: string,
    displayName: string,
  ): Promise<UserRow | null> {
    let lastConflictError: Prisma.PrismaClientKnownRequestError | undefined;

    for (let attempt = 0; attempt < TRANSACTION_ATTEMPTS; attempt += 1) {
      try {
        return await this.identityWrite(
          async (tx) => {
            const userCount = await tx.user.count();
            if (userCount !== 0) {
              return null;
            }

            const user = await tx.user.create({
              data: {
                displayName,
                isAdmin: true,
              },
            });
            const device = await tx.device.create({
              data: {
                userId: user.id,
                publicKey,
                kind: "desktop",
                name: "legacy",
              },
            });
            return toUser({ ...user, devices: [device] });
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
      } catch (error) {
        if (isPrismaKnownRequestError(error, "P2034")) {
          lastConflictError = error;
          continue;
        }
        throw error;
      }
    }

    throw lastConflictError ?? new Error("Unable to bootstrap admin");
  }

  async findUserByPublicKey(publicKey: string): Promise<UserRow | null> {
    const device = await this.prisma.device.findFirst({
      where: { publicKey, revokedAt: null },
      include: {
        user: {
          include: { devices: { where: { revokedAt: null }, orderBy: { createdAt: "asc" }, take: 1 } },
        },
      },
    });
    if (device === null) return null;
    const user = toUser(device.user);
    user.publicKey = device.publicKey;
    return user;
  }

  async findUserByEmail(email: string): Promise<UserRow | null> {
    const user = await this.prisma.user.findUnique({
      where: { email },
      include: { devices: { where: { revokedAt: null }, orderBy: { createdAt: "asc" }, take: 1 } },
    });
    return user ? toUser(user) : null;
  }

  async findUserById(userId: string): Promise<UserRow | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { devices: { where: { revokedAt: null }, orderBy: { createdAt: "asc" }, take: 1 } },
    });
    return user ? toUser(user) : null;
  }

  async findMachineByPublicKey(publicKey: string): Promise<MachineRow | null> {
    const machine = await this.prisma.machine.findUnique({
      where: { publicKey },
    });
    return machine === null ? null : toMachine(machine);
  }

  async findMachine(machineId: string): Promise<MachineRow | null> {
    const machine = await this.prisma.machine.findUnique({ where: { id: machineId } });
    return machine ? toMachine(machine) : null;
  }

  async isAdmin(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { isAdmin: true },
    });
    return user?.isAdmin ?? false;
  }

  async createUser(publicKey: string, displayName: string): Promise<UserRow> {
    return await this.identityWrite(async (tx) => {
      const user = await tx.user.create({
        data: {
          displayName,
          isAdmin: false,
        },
      });
      const device = await tx.device.create({
        data: {
          userId: user.id,
          publicKey,
          kind: "desktop",
          name: "legacy",
        },
      });
      return toUser({ ...user, devices: [device] });
    });
  }

  async createUserWithPassword(input: { email: string; passwordHash: string; displayName: string; emailVerifiedAt?: number }): Promise<UserRow> {
    const user = await this.identityWrite(async (tx) => await tx.user.create({
      data: {
        email: input.email,
        passwordHash: input.passwordHash,
        displayName: input.displayName,
        isAdmin: false,
        ...(input.emailVerifiedAt !== undefined ? { emailVerifiedAt: new Date(input.emailVerifiedAt) } : {}),
      },
    }));
    return toUser(user);
  }

  async setUserEmailVerified(userId: string, now: number): Promise<UserRow | null> {
    const result = await this.identityWrite(async (tx) => await tx.user.updateMany({
      where: { id: userId },
      data: { emailVerifiedAt: new Date(now) },
    }));

    if (result.count === 0) {
      return null;
    }

    // Read back outside the write transaction, exactly as before. It is a read, so it neither
    // needs the generation nor should hold its lock any longer than the write did.
    return await this.findUserById(userId);
  }

  async createMachine(
    publicKey: string,
    name: string,
    ownerUserId: string,
    workspaceId?: string,
  ): Promise<MachineRow> {
    const machine = await this.prisma.machine.create({
      data: {
        publicKey,
        name,
        ownerUserId,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        lastSeenAt: new Date(),
      },
    });
    return toMachine(machine);
  }

  async createInvite(
    kind: "user" | "machine",
    createdByUserId: string,
    expiresAt: number,
  ): Promise<InviteRow> {
    let lastUniqueError: Prisma.PrismaClientKnownRequestError | undefined;

    for (let attempt = 0; attempt < INVITE_CODE_ATTEMPTS; attempt += 1) {
      try {
        const invite = await this.prisma.invite.create({
          data: {
            code: generateInviteCode(),
            kind,
            createdByUserId,
            expiresAt: new Date(expiresAt),
          },
        });
        return toInvite(invite);
      } catch (error) {
        if (isPrismaKnownRequestError(error, "P2002")) {
          lastUniqueError = error;
          continue;
        }
        throw error;
      }
    }

    throw lastUniqueError ?? new Error("Unable to create unique invite code");
  }

  async consumeInvite(
    code: string,
    kind: "user" | "machine",
    now: number,
  ): Promise<InviteRow | null> {
    const result = await this.prisma.invite.updateMany({
      where: {
        code,
        kind,
        usedByPrincipalId: null,
        expiresAt: { gt: new Date(now) },
      },
      data: {
        usedByPrincipalId: "consumed",
      },
    });

    if (result.count === 0) {
      return null;
    }

    const invite = await this.prisma.invite.findUnique({
      where: { code },
    });
    return invite === null ? null : toInvite(invite);
  }

  async touchMachine(machineId: string, lastSeenAt: number): Promise<void> {
    await this.prisma.machine.updateMany({
      where: { id: machineId },
      data: { lastSeenAt: new Date(lastSeenAt) },
    });
  }

  async listMachines(): Promise<MachineRow[]> {
    const machines = await this.prisma.machine.findMany({
      orderBy: { createdAt: "asc" },
    });
    return machines.map(toMachine);
  }

  async claimMachineFence(input: { machineId: string; fenceEpoch: number; writerId: string; now: number }): Promise<MachineFenceClaim | null> {
    // Serializable: two hosts racing their claims must not both read the old mark and
    // both conclude they took the lease.
    //
    // Since the F2 split the transaction spans two tables — it reads `Machine` (identity,
    // to tell "no such machine" from "no lease yet") and reads-then-writes `MachineFence`
    // in the same snapshot. The read and the compare-and-set are still one serializable
    // unit, so the guarantee is unchanged: of two concurrent claims, one commits and the
    // other is rejected by Postgres (40001) rather than deciding against a stale mark.
    // The write is an upsert because a machine enrolled after this migration has no fence
    // row until its first claim, and once identity moves to `cadre-api` the relay can no
    // longer assume anything created the row on its behalf.
    return await this.prisma.$transaction(async (tx) => {
      const machine = await tx.machine.findUnique({
        where: { id: input.machineId },
        select: { fence: { select: FENCE_SELECT } },
      });
      if (machine === null) return null;
      const current = toFence(input.machineId, machine.fence ?? UNCLAIMED_FENCE);
      const outcome = decideFenceClaim(current, input);
      if (outcome === "fenced") {
        const updated = await tx.machineFence.upsert({
          where: { machineId: input.machineId },
          update: { fenceConflictCount: { increment: 1 }, fenceConflictAt: new Date(input.now) },
          // Unreachable in practice: an unclaimed fence never decides "fenced". Written
          // out anyway so the upsert is correct rather than merely unexercised.
          create: {
            machineId: input.machineId,
            fenceConflictCount: 1,
            fenceConflictAt: new Date(input.now),
          },
          select: FENCE_SELECT,
        });
        return { outcome, fence: toFence(input.machineId, updated) };
      }
      const superseded = outcome === "claimed" && current.writerId !== undefined && current.writerId !== input.writerId
        ? current.writerId
        : undefined;
      const claimed = {
        fenceEpoch: input.fenceEpoch,
        fenceWriterId: input.writerId,
        fenceClaimedAt: new Date(input.now),
      };
      const updated = await tx.machineFence.upsert({
        where: { machineId: input.machineId },
        update: claimed,
        create: { machineId: input.machineId, ...claimed },
        select: FENCE_SELECT,
      });
      return {
        outcome,
        fence: toFence(input.machineId, updated),
        ...(superseded !== undefined ? { supersededWriterId: superseded } : {}),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async getMachineFence(machineId: string): Promise<MachineFenceRow | null> {
    // One round trip that distinguishes the two nulls: no machine (null) from a machine
    // whose lease has never been claimed (`fence: null` -> the unclaimed defaults).
    const machine = await this.prisma.machine.findUnique({
      where: { id: machineId },
      select: { fence: { select: FENCE_SELECT } },
    });
    return machine === null ? null : toFence(machineId, machine.fence ?? UNCLAIMED_FENCE);
  }

  async recordMachineFenceConflict(machineId: string, now: number): Promise<MachineFenceRow | null> {
    try {
      // A single upsert keeps the increment atomic against concurrent refusals, exactly as
      // the pre-split single-statement update did. A machine that has never claimed still
      // records the conflict — the refusal is the operator's evidence, and losing it
      // because no daemon ever reached the uplink is precisely the case worth seeing.
      const row = await this.prisma.machineFence.upsert({
        where: { machineId },
        update: { fenceConflictCount: { increment: 1 }, fenceConflictAt: new Date(now) },
        create: {
          machineId,
          fenceConflictCount: 1,
          fenceConflictAt: new Date(now),
        },
        select: FENCE_SELECT,
      });
      return toFence(machineId, row);
    } catch (error) {
      // P2003: the machine id has no identity row, so the insert violates the foreign key.
      // Before the split the same case surfaced as P2025 on the update. Both mean "no such
      // machine", and both answer null.
      if (!isPrismaKnownRequestError(error, "P2025") && !isPrismaKnownRequestError(error, "P2003")) throw error;
      return null;
    }
  }

  async upsertSession(session: RegistrySession): Promise<void> {
    await this.prisma.session.upsert({
      where: { id: session.sessionId },
      create: {
        id: session.sessionId,
        machineId: session.machineId,
        state: session.state,
        status: session.status,
        encryptedMeta: session.encryptedMeta,
        updatedAt: new Date(session.updatedAt),
      },
      update: {
        machineId: session.machineId,
        state: session.state,
        status: session.status,
        encryptedMeta: session.encryptedMeta,
        updatedAt: new Date(session.updatedAt),
      },
    });
  }

  async removeSession(sessionId: string): Promise<void> {
    await this.prisma.session.deleteMany({
      where: { id: sessionId },
    });
  }

  async findSession(sessionId: string): Promise<RegistrySession | null> {
    const session = await this.prisma.session.findUnique({ where: { id: sessionId } });
    return session ? toSession(session) : null;
  }

  async listSessions(machineId: string): Promise<RegistrySession[]> {
    const sessions = await this.prisma.session.findMany({
      where: { machineId },
      orderBy: { updatedAt: "asc" },
    });
    return sessions.map(toSession);
  }

  async upsertKeyGrant(grant: KeyGrant): Promise<void> {
    const where = {
      machineId_scope_sessionId_granteeUserId_granteeDeviceId_keyId: {
        machineId: grant.machineId, scope: grant.scope,
        sessionId: grant.sessionId ?? "", granteeUserId: grant.granteeUserId,
        granteeDeviceId: "", keyId: grant.keyId ?? 0,
      },
    };
    const data = {
      machineId: grant.machineId, scope: grant.scope, sessionId: grant.sessionId ?? "",
      granteeUserId: grant.granteeUserId, granteeDeviceId: "", keyId: grant.keyId ?? 0,
      boxedKey: grant.boxedKey, nonce: grant.nonce,
      senderPublicKey: grant.senderPublicKey,
    };
    await this.prisma.keyGrant.upsert({ where, create: data, update: data });
  }

  async listKeyGrants(machineId: string, granteeUserId: string): Promise<KeyGrant[]> {
    // Ascending epoch: consumers that keep only one live key per session (the transport
    // client ignores keyId) must end up holding the newest, not an arbitrary older one.
    const rows = await this.prisma.keyGrant.findMany({
      where: { machineId, granteeUserId },
      orderBy: { keyId: "asc" },
    });
    return rows.map((row) => ({
      scope: row.scope === "machine" ? ("machine" as const) : ("session" as const),
      machineId: row.machineId,
      sessionId: row.sessionId === "" ? undefined : row.sessionId,
      granteeUserId: row.granteeUserId,
      boxedKey: row.boxedKey, nonce: row.nonce, senderPublicKey: row.senderPublicKey,
      keyId: row.keyId,
    }));
  }

  async createDevice(input: { userId: string; publicKey: string; kind: DeviceKind; name: string }): Promise<DeviceRow> {
    return toDevice(await this.identityWrite(async (tx) => await tx.device.create({
      data: {
        userId: input.userId,
        publicKey: input.publicKey,
        kind: input.kind,
        name: input.name,
      },
    })));
  }

  async findDeviceByPublicKey(publicKey: string): Promise<DeviceRow | null> {
    const row = await this.prisma.device.findFirst({
      where: { publicKey, revokedAt: null },
    });
    return row ? toDevice(row) : null;
  }

  async listDevices(userId: string): Promise<DeviceRow[]> {
    return (await this.prisma.device.findMany({ where: { userId } })).map(toDevice);
  }

  async revokeDevice(deviceId: string, now: number): Promise<DeviceRow | null> {
    // The existence read moved inside the transaction along with the update. It has to be on the
    // write's connection anyway now, and being there closes the gap in which the device could be
    // deleted between "it exists" and "revoke it" -- which used to surface as a P2025 rather
    // than as the `null` this signature promises.
    return await this.identityWrite(async (tx) => {
      const row = await tx.device.findUnique({ where: { id: deviceId } });
      if (!row) return null;
      return toDevice(await tx.device.update({
        where: { id: deviceId },
        data: { revokedAt: new Date(now) },
      }));
    });
  }

  async setUserRecoveryKey(input: { userId: string; recoveryPublicKey: string; recoveryCodeWrap: string }): Promise<UserRow | null> {
    const result = await this.identityWrite(async (tx) => await tx.user.updateMany({
      where: { id: input.userId },
      data: { recoveryPublicKey: input.recoveryPublicKey, recoveryCodeWrap: input.recoveryCodeWrap },
    }));
    if (result.count === 0) return null;
    return await this.findUserById(input.userId);
  }

  async getUserRecoveryKey(userId: string): Promise<{ recoveryPublicKey: string; recoveryCodeWrap: string } | null> {
    const row = await this.prisma.user.findUnique({ where: { id: userId }, select: { recoveryPublicKey: true, recoveryCodeWrap: true } });
    if (!row || row.recoveryPublicKey === null || row.recoveryCodeWrap === null) return null;
    return { recoveryPublicKey: row.recoveryPublicKey, recoveryCodeWrap: row.recoveryCodeWrap };
  }

  async upsertUserRecoveryWrap(input: { userId: string; deviceId: string; boxed: string; nonce: string; senderPublicKey: string }): Promise<UserRecoveryWrapRow> {
    return toUserRecoveryWrap(await this.identityWrite(async (tx) => await tx.userRecoveryWrap.upsert({
      where: { userId_deviceId: { userId: input.userId, deviceId: input.deviceId } },
      create: input,
      update: { boxed: input.boxed, nonce: input.nonce, senderPublicKey: input.senderPublicKey },
    })));
  }

  async findUserRecoveryWrap(userId: string, deviceId: string): Promise<UserRecoveryWrapRow | null> {
    const row = await this.prisma.userRecoveryWrap.findUnique({ where: { userId_deviceId: { userId, deviceId } } });
    return row ? toUserRecoveryWrap(row) : null;
  }

  async listUserRecoveryWraps(userId: string): Promise<UserRecoveryWrapRow[]> {
    return (await this.prisma.userRecoveryWrap.findMany({ where: { userId } })).map(toUserRecoveryWrap);
  }

  async createRecoveryShare(input: { userId: string; guardianDeviceId: string; threshold: number; totalShares: number; sealedShare: string; nonce: string; senderPublicKey: string }): Promise<RecoveryShareRow> {
    return toRecoveryShare(await this.identityWrite(async (tx) => await tx.recoveryShare.create({ data: input })));
  }

  async replaceRecoveryShares(userId: string, shares: { guardianDeviceId: string; threshold: number; totalShares: number; sealedShare: string; nonce: string; senderPublicKey: string }[]): Promise<RecoveryShareRow[]> {
    return await this.identityWrite(async (tx) => {
      await tx.recoveryShare.deleteMany({ where: { userId } });
      const rows = [];
      for (const share of shares) {
        rows.push(await tx.recoveryShare.create({ data: { userId, ...share } }));
      }
      return rows.map(toRecoveryShare);
    });
  }

  async listRecoveryShares(userId: string): Promise<RecoveryShareRow[]> {
    return (await this.prisma.recoveryShare.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
    })).map(toRecoveryShare);
  }

  async findRecoveryShareForDevice(userId: string, guardianDeviceId: string): Promise<RecoveryShareRow | null> {
    const row = await this.prisma.recoveryShare.findFirst({
      where: { userId, guardianDeviceId },
      orderBy: { createdAt: "asc" },
    });
    return row ? toRecoveryShare(row) : null;
  }

  async deleteRecoveryShare(id: string): Promise<boolean> {
    const result = await this.identityWrite(async (tx) => await tx.recoveryShare.deleteMany({ where: { id } }));
    return result.count > 0;
  }

  async createOrgRecoveryShare(input: { workspaceId: string; adminDeviceId: string; threshold: number; totalShares: number; sealedShare: string; nonce: string; senderPublicKey: string }): Promise<OrgRecoveryShareRow> {
    return toOrgRecoveryShare(await this.identityWrite(async (tx) => await tx.orgRecoveryShare.create({ data: input })));
  }

  async provisionOrgRecovery(input: {
    workspaceId: string;
    orgRecoveryPublicKey: string;
    shares: { adminDeviceId: string; threshold: number; totalShares: number; sealedShare: string; nonce: string; senderPublicKey: string }[];
  }): Promise<{ workspace: WorkspaceRow; shares: OrgRecoveryShareRow[] } | null> {
    return await this.identityWrite(async (tx) => {
      const updated = await tx.workspace.updateMany({
        where: { id: input.workspaceId },
        data: { recoveryMode: "org-key", orgRecoveryPublicKey: input.orgRecoveryPublicKey },
      });
      if (updated.count === 0) return null;

      // Only this generation's shares are replaced. Superseded generations stay: the
      // archives they open are still wrapped to the old key, and deleting their shares
      // made that ciphertext permanently unrecoverable.
      await tx.orgRecoveryShare.deleteMany({
        where: { workspaceId: input.workspaceId, orgRecoveryPublicKey: input.orgRecoveryPublicKey },
      });
      const rows = [];
      for (const share of input.shares) {
        rows.push(await tx.orgRecoveryShare.create({
          data: { workspaceId: input.workspaceId, orgRecoveryPublicKey: input.orgRecoveryPublicKey, ...share },
        }));
      }
      const workspace = await tx.workspace.findUnique({ where: { id: input.workspaceId } });
      return workspace ? { workspace: toWorkspace(workspace), shares: rows.map(toOrgRecoveryShare) } : null;
    });
  }

  async clearOrgRecovery(workspaceId: string): Promise<WorkspaceRow | null> {
    return await this.identityWrite(async (tx) => {
      const updated = await tx.workspace.updateMany({
        where: { id: workspaceId },
        data: { recoveryMode: "none", orgRecoveryPublicKey: null },
      });
      if (updated.count === 0) return null;
      await tx.orgRecoveryShare.deleteMany({ where: { workspaceId } });
      const workspace = await tx.workspace.findUnique({ where: { id: workspaceId } });
      return workspace ? toWorkspace(workspace) : null;
    });
  }

  async listOrgRecoveryShares(workspaceId: string): Promise<OrgRecoveryShareRow[]> {
    return (await this.prisma.orgRecoveryShare.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "asc" },
    })).map(toOrgRecoveryShare);
  }

  async findOrgRecoveryShareForDevice(workspaceId: string, adminDeviceId: string): Promise<OrgRecoveryShareRow | null> {
    const row = await this.prisma.orgRecoveryShare.findFirst({
      where: { workspaceId, adminDeviceId },
      orderBy: { createdAt: "asc" },
    });
    return row ? toOrgRecoveryShare(row) : null;
  }

  async deleteOrgRecoveryShare(id: string): Promise<boolean> {
    const result = await this.identityWrite(async (tx) => await tx.orgRecoveryShare.deleteMany({ where: { id } }));
    return result.count > 0;
  }

  async updateWorkspaceArchiveSettings(input: {
    workspaceId: string;
    archiveEnabled?: boolean;
    archiveRetentionDays?: number;
    recoveryMode?: "none" | "guardians" | "org-key";
    orgRecoveryPublicKey?: string | null;
  }): Promise<WorkspaceRow | null> {
    const data: Prisma.WorkspaceUpdateInput = {};
    if (input.archiveEnabled !== undefined) data.archiveEnabled = input.archiveEnabled;
    if (input.archiveRetentionDays !== undefined) data.archiveRetentionDays = input.archiveRetentionDays;
    if (input.recoveryMode !== undefined) data.recoveryMode = input.recoveryMode;
    if (input.orgRecoveryPublicKey !== undefined) data.orgRecoveryPublicKey = input.orgRecoveryPublicKey;
    const result = await this.prisma.workspace.updateMany({ where: { id: input.workspaceId }, data });
    if (result.count === 0) return null;
    return await this.findWorkspace(input.workspaceId);
  }

  async createSessionArchive(input: {
    sessionId: string;
    workspaceId: string;
    ownerUserId: string;
    machineId?: string;
    vendor: ArchiveVendor;
    parentSessionId?: string;
  }): Promise<SessionArchiveRow> {
    try {
      return toSessionArchive(await this.prisma.sessionArchive.create({
        data: {
          sessionId: input.sessionId,
          workspaceId: input.workspaceId,
          ownerUserId: input.ownerUserId,
          ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
          vendor: input.vendor,
          status: "active",
          ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
        },
      }));
    } catch (error) {
      if (!isPrismaKnownRequestError(error, "P2002")) throw error;
      const existing = await this.findSessionArchive(input.sessionId);
      if (existing !== null) return existing;
      throw error;
    }
  }

  async findSessionArchive(sessionId: string): Promise<SessionArchiveRow | null> {
    const row = await this.prisma.sessionArchive.findUnique({ where: { sessionId } });
    return row ? toSessionArchive(row) : null;
  }

  async findSessionArchiveById(archiveId: string): Promise<SessionArchiveRow | null> {
    const row = await this.prisma.sessionArchive.findUnique({ where: { id: archiveId } });
    return row ? toSessionArchive(row) : null;
  }

  async updateSessionArchiveStatus(archiveId: string, status: SessionArchiveStatus): Promise<SessionArchiveRow | null> {
    const result = await this.prisma.sessionArchive.updateMany({
      where: { id: archiveId },
      data: { status },
    });
    if (result.count === 0) return null;
    return await this.findSessionArchiveById(archiveId);
  }

  async incrementArchiveKeyId(archiveId: string, operationId?: string): Promise<number | null> {
    try {
      if (operationId === undefined) {
        const row = await this.prisma.sessionArchive.update({
          where: { id: archiveId },
          data: { currentKeyId: { increment: 1 } },
        });
        return row.currentKeyId;
      }
      // Conditional update: only bumps when this operation has not been applied, so
      // two concurrent retries of the same id cannot both increment. The null branch
      // is spelled out because `not: operationId` alone would not match a NULL column.
      return await this.prisma.$transaction(async (tx) => {
        await tx.sessionArchive.updateMany({
          where: {
            id: archiveId,
            OR: [{ lastRotationId: null }, { lastRotationId: { not: operationId } }],
          },
          data: { currentKeyId: { increment: 1 }, lastRotationId: operationId },
        });
        const row = await tx.sessionArchive.findUnique({
          where: { id: archiveId },
          select: { currentKeyId: true },
        });
        return row?.currentKeyId ?? null;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (!isPrismaKnownRequestError(error, "P2025")) throw error;
      return null;
    }
  }

  async listSessionArchivesByWorkspace(workspaceId: string): Promise<SessionArchiveRow[]> {
    return (await this.prisma.sessionArchive.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "asc" },
    })).map(toSessionArchive);
  }

  async deleteSessionArchive(archiveId: string): Promise<boolean> {
    const result = await this.prisma.sessionArchive.deleteMany({ where: { id: archiveId } });
    return result.count > 0;
  }

  async registerArchiveChunk(input: {
    archiveId: string;
    index: number;
    keyId: number;
    objectKey: string;
    expectedKeyId?: number;
  }): Promise<ArchiveChunkRow | null> {
    if (input.expectedKeyId !== undefined) {
      // Serializable so a rotation cannot slip between the epoch check and the write:
      // a chunk stamped with an epoch whose wraps hold a different key is unreadable.
      return await this.prisma.$transaction(async (tx) => {
        const archive = await tx.sessionArchive.findUnique({
          where: { id: input.archiveId },
          select: { currentKeyId: true },
        });
        if (archive === null || archive.currentKeyId !== input.expectedKeyId) return null;
        return await this.upsertChunkSlot(tx, input);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    }
    return await this.upsertChunkSlot(this.prisma, input);
  }

  private async upsertChunkSlot(
    tx: Pick<PrismaClient, "archiveChunk">,
    input: { archiveId: string; index: number; keyId: number; objectKey: string },
  ): Promise<ArchiveChunkRow> {
    try {
      return toArchiveChunk(await tx.archiveChunk.create({
        data: {
          archiveId: input.archiveId,
          index: input.index,
          keyId: input.keyId,
          objectKey: input.objectKey,
        },
      }));
    } catch (error) {
      if (!isPrismaKnownRequestError(error, "P2002")) throw error;
      const existing = await tx.archiveChunk.findUnique({
        where: { archiveId_index: { archiveId: input.archiveId, index: input.index } },
      });
      if (existing === null) throw error;
      // A confirmed chunk is immutable - its ciphertext is already sealed under the
      // epoch it carries. An unconfirmed one is a predecessor's abandoned slot, so
      // re-stamp it: returning it as-is would hand back the old epoch and object key
      // while the caller uploads ciphertext sealed under the current key.
      if (existing.confirmed) return toArchiveChunk(existing);
      return toArchiveChunk(await tx.archiveChunk.update({
        where: { archiveId_index: { archiveId: input.archiveId, index: input.index } },
        data: { keyId: input.keyId, objectKey: input.objectKey },
      }));
    }
  }

  async confirmArchiveChunk(input: {
    archiveId: string;
    index: number;
    nonce: string;
    size: number;
    expectedKeyId?: number;
  }): Promise<ArchiveChunkRow | null> {
    return await this.prisma.$transaction(async (tx) => {
      const confirmedAt = new Date();
      const result = await tx.archiveChunk.updateMany({
        where: {
          archiveId: input.archiveId,
          index: input.index,
          confirmed: false,
          // Skips the write when a later writer re-stamped this slot.
          ...(input.expectedKeyId !== undefined ? { keyId: input.expectedKeyId } : {}),
        },
        data: {
          nonce: input.nonce,
          size: input.size,
          confirmed: true,
          confirmedAt,
        },
      });
      if (result.count > 0) {
        await tx.sessionArchive.update({
          where: { id: input.archiveId },
          data: {
            chunkCount: { increment: 1 },
            totalBytes: { increment: input.size },
          },
        });
      }
      const row = await tx.archiveChunk.findUnique({
        where: { archiveId_index: { archiveId: input.archiveId, index: input.index } },
      });
      return row ? toArchiveChunk(row) : null;
    });
  }

  async listArchiveChunks(archiveId: string): Promise<ArchiveChunkRow[]> {
    return (await this.prisma.archiveChunk.findMany({
      where: { archiveId },
      orderBy: [{ keyId: "asc" }, { index: "asc" }],
    })).map(toArchiveChunk);
  }

  async listUnconfirmedChunksOlderThan(cutoffMs: number): Promise<ArchiveChunkRow[]> {
    return (await this.prisma.archiveChunk.findMany({
      where: {
        confirmed: false,
        createdAt: { lt: new Date(cutoffMs) },
      },
      orderBy: { createdAt: "asc" },
    })).map(toArchiveChunk);
  }

  async deleteArchiveChunk(archiveId: string, index: number): Promise<boolean> {
    const result = await this.prisma.archiveChunk.deleteMany({
      where: { archiveId, index },
    });
    return result.count > 0;
  }

  async upsertArchiveKeyWrap(input: {
    archiveId: string;
    keyId: number;
    recipient: ArchiveKeyWrapRecipient;
    boxed: string;
    nonce: string;
    senderPublicKey: string;
  }): Promise<ArchiveKeyWrapRow> {
    return toArchiveKeyWrap(await this.prisma.archiveKeyWrap.upsert({
      where: {
        archiveId_keyId_recipient: {
          archiveId: input.archiveId,
          keyId: input.keyId,
          recipient: input.recipient,
        },
      },
      create: input,
      update: {
        boxed: input.boxed,
        nonce: input.nonce,
        senderPublicKey: input.senderPublicKey,
      },
    }));
  }

  async listArchiveKeyWraps(archiveId: string): Promise<ArchiveKeyWrapRow[]> {
    return (await this.prisma.archiveKeyWrap.findMany({
      where: { archiveId },
      orderBy: [{ keyId: "asc" }, { recipient: "asc" }],
    })).map(toArchiveKeyWrap);
  }

  async findArchiveKeyWrap(archiveId: string, recipient: ArchiveKeyWrapRecipient, keyId: number): Promise<ArchiveKeyWrapRow | null> {
    const row = await this.prisma.archiveKeyWrap.findUnique({
      where: { archiveId_keyId_recipient: { archiveId, keyId, recipient } },
    });
    return row ? toArchiveKeyWrap(row) : null;
  }

  async createEmailVerification(input: { tokenHash: string; userId: string; expiresAt: number }): Promise<EmailVerificationRow> {
    return toEmailVerification(await this.prisma.emailVerification.create({
      data: {
        tokenHash: input.tokenHash,
        userId: input.userId,
        expiresAt: new Date(input.expiresAt),
      },
    }));
  }

  async consumeEmailVerification(tokenHash: string, now: number): Promise<EmailVerificationRow | null> {
    return await this.prisma.$transaction(async (tx) => {
      const row = await tx.emailVerification.findUnique({ where: { tokenHash } });
      if (!row || row.consumedAt !== null || row.expiresAt.getTime() <= now) {
        return null;
      }

      const updated = await tx.emailVerification.update({
        where: { tokenHash },
        data: { consumedAt: new Date(now) },
      });
      return toEmailVerification(updated);
    });
  }

  async createRefreshToken(input: { tokenHash: string; userId: string; deviceId?: string; expiresAt: number }): Promise<RefreshTokenRow> {
    return toRefreshToken(await this.identityWrite(async (tx) => await tx.refreshToken.create({
      data: {
        tokenHash: input.tokenHash,
        userId: input.userId,
        expiresAt: new Date(input.expiresAt),
        ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
      },
    })));
  }

  async findRefreshToken(tokenHash: string): Promise<RefreshTokenRow | null> {
    const row = await this.prisma.refreshToken.findUnique({ where: { tokenHash } });
    return row ? toRefreshToken(row) : null;
  }

  /**
   * Claims the token for one caller: null means it was already spent.
   *
   * The revokedAt guard has to live in the UPDATE's WHERE, not in a preceding
   * SELECT. Under READ COMMITTED a concurrent transaction's SELECT still sees
   * the pre-update snapshot, so a read-then-write lets every racer through —
   * measured at 8/8 winners. Matching on revokedAt = null instead makes the
   * losers re-evaluate against the committed row and match nothing.
   */
  async revokeRefreshToken(tokenHash: string, now: number): Promise<RefreshTokenRow | null> {
    return await this.identityWrite(async (tx) => {
      const claimed = await tx.refreshToken.updateMany({
        where: { tokenHash, revokedAt: null },
        data: { revokedAt: new Date(now) },
      });
      if (claimed.count === 0) return null;

      return toRefreshToken(await tx.refreshToken.findUniqueOrThrow({ where: { tokenHash } }));
    });
  }

  async createWorkspace(input: { name: string; ownerUserId: string }): Promise<WorkspaceRow> {
    return await this.prisma.$transaction(async (tx) => {
      const workspace = await tx.workspace.create({
        data: { name: input.name },
      });
      await tx.workspaceMember.create({
        data: {
          workspaceId: workspace.id,
          userId: input.ownerUserId,
          role: "owner",
        },
      });
      return toWorkspace(workspace);
    });
  }

  async findWorkspace(workspaceId: string): Promise<WorkspaceRow | null> {
    const row = await this.prisma.workspace.findUnique({ where: { id: workspaceId } });
    return row ? toWorkspace(row) : null;
  }

  async listWorkspacesWithArchiveRetention(): Promise<WorkspaceRow[]> {
    return (await this.prisma.workspace.findMany({
      where: { archiveRetentionDays: { gt: 0 } },
      orderBy: { createdAt: "asc" },
    })).map(toWorkspace);
  }

  async listWorkspacesForUser(userId: string): Promise<{ workspace: WorkspaceRow; role: WorkspaceRole }[]> {
    const rows = await this.prisma.workspaceMember.findMany({
      where: { userId },
      include: { workspace: true },
      orderBy: { createdAt: "asc" },
    });
    return rows.map((row) => ({
      workspace: toWorkspace(row.workspace),
      role: toWorkspaceRole(row.role),
    }));
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<WorkspaceRow | null> {
    const result = await this.prisma.workspace.updateMany({
      where: { id: workspaceId },
      data: { name },
    });
    if (result.count === 0) return null;
    return await this.findWorkspace(workspaceId);
  }

  async deleteWorkspace(workspaceId: string): Promise<boolean> {
    return await this.prisma.$transaction(async (tx) => {
      const workspace = await tx.workspace.findUnique({
        where: { id: workspaceId },
        select: { id: true },
      });
      if (!workspace) return false;

      const projects = await tx.workspaceProject.findMany({
        where: { workspaceId },
        select: { id: true },
      });
      const projectIds = projects.map((project) => project.id);

      await tx.machine.updateMany({
        where: { workspaceId },
        data: { workspaceId: null },
      });
      if (projectIds.length > 0) {
        await tx.session.updateMany({
          where: { projectId: { in: projectIds } },
          data: { projectId: null },
        });
        await tx.projectCheckout.deleteMany({
          where: { projectId: { in: projectIds } },
        });
        await tx.workspaceProjectMember.deleteMany({
          where: { projectId: { in: projectIds } },
        });
      }
      await tx.workspaceInvite.deleteMany({ where: { workspaceId } });
      await tx.workspaceMember.deleteMany({ where: { workspaceId } });
      await tx.workspaceProject.deleteMany({ where: { workspaceId } });
      await tx.workspace.delete({ where: { id: workspaceId } });
      return true;
    });
  }

  async upsertWorkspaceMember(input: { workspaceId: string; userId: string; role: WorkspaceRole }): Promise<WorkspaceMemberRow> {
    return toWorkspaceMember(await this.prisma.workspaceMember.upsert({
      where: {
        workspaceId_userId: {
          workspaceId: input.workspaceId,
          userId: input.userId,
        },
      },
      create: input,
      update: { role: input.role },
    }));
  }

  /**
   * `update: {}` is the whole point: one statement that inserts when the row is absent and leaves
   * an existing role untouched when it is not. Read-then-write would let two concurrent redemptions
   * race, and — worse — would make "already a member" a decision the caller re-derives rather than
   * one the database enforces.
   */
  async addWorkspaceMemberIfAbsent(input: { workspaceId: string; userId: string; role: WorkspaceRole }): Promise<WorkspaceMemberRow> {
    return toWorkspaceMember(await this.prisma.workspaceMember.upsert({
      where: {
        workspaceId_userId: {
          workspaceId: input.workspaceId,
          userId: input.userId,
        },
      },
      create: input,
      update: {},
    }));
  }

  async findWorkspaceMember(workspaceId: string, userId: string): Promise<WorkspaceMemberRow | null> {
    const row = await this.prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
    });
    return row ? toWorkspaceMember(row) : null;
  }

  async listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMemberRow[]> {
    return (await this.prisma.workspaceMember.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "asc" },
    })).map(toWorkspaceMember);
  }

  async removeWorkspaceMember(workspaceId: string, userId: string): Promise<boolean> {
    // One transaction: a project row surviving a failed membership delete would leave exactly the
    // invisible-grant state the cascade exists to prevent. See the interface doc for why (#102).
    const [, result] = await this.prisma.$transaction([
      this.prisma.workspaceProjectMember.deleteMany({
        where: { userId, project: { workspaceId } },
      }),
      this.prisma.workspaceMember.deleteMany({
        where: { workspaceId, userId },
      }),
    ]);
    return result.count > 0;
  }

  async createWorkspaceProject(input: { workspaceId: string; name: string }): Promise<WorkspaceProjectRow> {
    return toWorkspaceProject(await this.prisma.workspaceProject.create({
      data: input,
    }));
  }

  async findWorkspaceProject(projectId: string): Promise<WorkspaceProjectRow | null> {
    const row = await this.prisma.workspaceProject.findUnique({ where: { id: projectId } });
    return row ? toWorkspaceProject(row) : null;
  }

  async listWorkspaceProjects(workspaceId: string): Promise<WorkspaceProjectRow[]> {
    return (await this.prisma.workspaceProject.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "asc" },
    })).map(toWorkspaceProject);
  }

  async createCheckout(input: { projectId: string; machineId: string; path: string; daemonProjectId?: string }): Promise<WorkspaceProjectCheckoutRow> {
    return toWorkspaceProjectCheckout(await this.prisma.projectCheckout.create({
      data: {
        projectId: input.projectId,
        machineId: input.machineId,
        path: input.path,
        ...(input.daemonProjectId !== undefined ? { daemonProjectId: input.daemonProjectId } : {}),
      },
    }));
  }

  async findCheckout(checkoutId: string): Promise<WorkspaceProjectCheckoutRow | null> {
    const row = await this.prisma.projectCheckout.findUnique({ where: { id: checkoutId } });
    return row ? toWorkspaceProjectCheckout(row) : null;
  }

  async listCheckoutsForProject(projectId: string): Promise<WorkspaceProjectCheckoutRow[]> {
    return (await this.prisma.projectCheckout.findMany({
      where: { projectId },
      orderBy: { createdAt: "asc" },
    })).map(toWorkspaceProjectCheckout);
  }

  async listCheckoutsForUser(userId: string): Promise<{ checkout: WorkspaceProjectCheckoutRow; projectName: string; workspaceId: string }[]> {
    const rows = await this.prisma.projectCheckout.findMany({
      where: {
        project: {
          workspace: {
            members: {
              some: { userId },
            },
          },
        },
      },
      include: {
        project: {
          select: {
            name: true,
            workspaceId: true,
          },
        },
      },
      orderBy: { createdAt: "asc" },
    });
    return rows.map((row) => ({
      checkout: toWorkspaceProjectCheckout(row),
      projectName: row.project.name,
      workspaceId: row.project.workspaceId,
    }));
  }

  async deleteCheckout(checkoutId: string): Promise<WorkspaceProjectCheckoutRow | null> {
    return await this.prisma.$transaction(async (tx) => {
      const row = await tx.projectCheckout.findUnique({ where: { id: checkoutId } });
      if (!row) return null;
      await tx.projectCheckout.delete({ where: { id: checkoutId } });
      return toWorkspaceProjectCheckout(row);
    });
  }

  async setCheckoutDaemonProjectId(checkoutId: string, daemonProjectId: string): Promise<WorkspaceProjectCheckoutRow | null> {
    const result = await this.prisma.projectCheckout.updateMany({
      where: { id: checkoutId },
      data: { daemonProjectId },
    });
    if (result.count === 0) return null;
    return await this.findCheckout(checkoutId);
  }

  async deleteWorkspaceProject(projectId: string): Promise<boolean> {
    return await this.prisma.$transaction(async (tx) => {
      const result = await tx.workspaceProject.findUnique({
        where: { id: projectId },
        select: { id: true },
      });
      if (!result) return false;
      await tx.session.updateMany({
        where: { projectId },
        data: { projectId: null },
      });
      await tx.projectCheckout.deleteMany({ where: { projectId } });
      await tx.workspaceProjectMember.deleteMany({ where: { projectId } });
      await tx.workspaceProject.delete({ where: { id: projectId } });
      return true;
    });
  }

  async upsertProjectMember(input: { projectId: string; userId: string; role: WorkspaceRole }): Promise<WorkspaceProjectMemberRow> {
    return toWorkspaceProjectMember(await this.prisma.workspaceProjectMember.upsert({
      where: {
        projectId_userId: {
          projectId: input.projectId,
          userId: input.userId,
        },
      },
      create: input,
      update: { role: input.role },
    }));
  }

  async findProjectMember(projectId: string, userId: string): Promise<WorkspaceProjectMemberRow | null> {
    const row = await this.prisma.workspaceProjectMember.findUnique({
      where: { projectId_userId: { projectId, userId } },
    });
    return row ? toWorkspaceProjectMember(row) : null;
  }

  async listProjectMembers(projectId: string): Promise<WorkspaceProjectMemberRow[]> {
    return (await this.prisma.workspaceProjectMember.findMany({
      where: { projectId },
    })).map(toWorkspaceProjectMember);
  }

  async removeProjectMember(projectId: string, userId: string): Promise<boolean> {
    const result = await this.prisma.workspaceProjectMember.deleteMany({
      where: { projectId, userId },
    });
    return result.count > 0;
  }

  async createWorkspaceInvite(input: { workspaceId: string; role: WorkspaceRole; createdByUserId: string; expiresAt: number }): Promise<WorkspaceInviteRow> {
    let lastUniqueError: Prisma.PrismaClientKnownRequestError | undefined;

    for (let attempt = 0; attempt < INVITE_CODE_ATTEMPTS; attempt += 1) {
      try {
        return toWorkspaceInvite(await this.prisma.workspaceInvite.create({
          data: {
            code: generateInviteCode(),
            workspaceId: input.workspaceId,
            role: input.role,
            createdByUserId: input.createdByUserId,
            expiresAt: new Date(input.expiresAt),
          },
        }));
      } catch (error) {
        if (isPrismaKnownRequestError(error, "P2002")) {
          lastUniqueError = error;
          continue;
        }
        throw error;
      }
    }

    throw lastUniqueError ?? new Error("Unable to create unique workspace invite code");
  }

  async consumeWorkspaceInvite(code: string, userId: string, now: number): Promise<WorkspaceInviteRow | null> {
    return await this.prisma.$transaction(async (tx) => {
      // The role check comes before the claim, so an invite that can never be redeemed is not
      // burned by refusing it. See `isRedeemableRole` for why redemption re-checks the stored role
      // instead of trusting that the mint-time bound was in force when the row was written.
      const candidate = await tx.workspaceInvite.findUnique({ where: { code } });
      if (candidate !== null && !isRedeemableRole(candidate.role as WorkspaceRole)) return null;

      const result = await tx.workspaceInvite.updateMany({
        where: {
          code,
          usedByUserId: null,
          expiresAt: { gt: new Date(now) },
        },
        data: { usedByUserId: userId },
      });

      if (result.count === 0) {
        return null;
      }

      const invite = await tx.workspaceInvite.findUnique({ where: { code } });
      if (!invite) return null;

      await tx.workspaceMember.upsert({
        where: {
          workspaceId_userId: {
            workspaceId: invite.workspaceId,
            userId,
          },
        },
        create: {
          workspaceId: invite.workspaceId,
          userId,
          role: invite.role,
        },
        // Never rewrite a role the user already holds — see `addWorkspaceMemberIfAbsent`.
        update: {},
      });

      return toWorkspaceInvite(invite);
    });
  }

  async setMachineWorkspace(machineId: string, workspaceId: string): Promise<MachineRow | null> {
    const result = await this.prisma.machine.updateMany({
      where: { id: machineId },
      data: { workspaceId },
    });
    if (result.count === 0) return null;
    return await this.findMachine(machineId);
  }

  async listMachinesInWorkspace(workspaceId: string): Promise<MachineRow[]> {
    return (await this.prisma.machine.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "asc" },
    })).map(toMachine);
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
    return toAuthKey(await this.prisma.authKey.create({
      data: {
        tokenHash: input.tokenHash,
        workspaceId: input.workspaceId,
        createdByUserId: input.createdByUserId,
        role: input.role,
        name: input.name,
        maxUses: input.maxUses,
        expiresAt: new Date(input.expiresAt),
      },
    }));
  }

  async findAuthKeyByHash(tokenHash: string): Promise<AuthKeyRow | null> {
    const row = await this.prisma.authKey.findUnique({ where: { tokenHash } });
    return row ? toAuthKey(row) : null;
  }

  async listAuthKeys(workspaceId: string): Promise<AuthKeyRow[]> {
    return (await this.prisma.authKey.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "asc" },
    })).map(toAuthKey);
  }

  async revokeAuthKey(id: string, now: number): Promise<AuthKeyRow | null> {
    const result = await this.prisma.authKey.updateMany({
      where: { id },
      data: { revokedAt: new Date(now) },
    });
    if (result.count === 0) return null;
    const row = await this.prisma.authKey.findUnique({ where: { id } });
    return row ? toAuthKey(row) : null;
  }

  /**
   * Spend one use of an auth key, or refuse.
   *
   * The claim has to be a *single conditional UPDATE*, not a read followed by a write. Postgres
   * runs a Prisma interactive transaction at READ COMMITTED, so the previous read-then-update
   * shape let two concurrent enrollments both observe `uses = 0` and both write `uses = 1`: a
   * `maxUses: 1` credential enrolled two machines, and "single-use" held only for callers who
   * arrived one at a time. An `updateMany` whose `where` carries the guard compiles to
   * `UPDATE ... WHERE ...`, so the second transaction blocks on the row lock and then re-checks
   * its qualification against the committed row - and matches nothing.
   *
   * `maxUses` is immutable once the key is created, so reading it first and folding it into the
   * guard as a literal is safe; `uses`, `revokedAt` and `expiresAt` are all re-checked inside the
   * atomic statement rather than trusted from the read.
   */
  async incrementAuthKeyUses(id: string): Promise<AuthKeyRow | null> {
    return await this.prisma.$transaction(async (tx) => {
      const row = await tx.authKey.findUnique({ where: { id } });
      if (row === null) return null;

      const claimed = await tx.authKey.updateMany({
        where: {
          id,
          revokedAt: null,
          expiresAt: { gt: new Date() },
          ...(row.maxUses === 0 ? {} : { uses: { lt: row.maxUses } }),
        },
        data: { uses: { increment: 1 } },
      });
      if (claimed.count === 0) return null;

      return toAuthKey(await tx.authKey.findUniqueOrThrow({ where: { id } }));
    });
  }

  async createDeviceAuthRequest(input: {
    deviceCodeHash: string;
    userCode: string;
    deviceKind: string;
    devicePublicKey?: string;
    expiresAt: number;
  }): Promise<DeviceAuthRequestRow> {
    return toDeviceAuthRequest(await this.prisma.deviceAuthRequest.create({
      data: {
        deviceCodeHash: input.deviceCodeHash,
        userCode: input.userCode,
        status: "pending",
        deviceKind: input.deviceKind,
        ...(input.devicePublicKey !== undefined ? { devicePublicKey: input.devicePublicKey } : {}),
        expiresAt: new Date(input.expiresAt),
      },
    }));
  }

  async findDeviceAuthRequestByUserCode(userCode: string): Promise<DeviceAuthRequestRow | null> {
    const row = await this.prisma.deviceAuthRequest.findUnique({ where: { userCode } });
    return row ? toDeviceAuthRequest(row) : null;
  }

  async findDeviceAuthRequestByCodeHash(deviceCodeHash: string): Promise<DeviceAuthRequestRow | null> {
    const row = await this.prisma.deviceAuthRequest.findUnique({ where: { deviceCodeHash } });
    return row ? toDeviceAuthRequest(row) : null;
  }

  async approveDeviceAuthRequest(id: string, userId: string, now: number): Promise<DeviceAuthRequestRow | null> {
    return await this.prisma.$transaction(async (tx) => {
      const row = await tx.deviceAuthRequest.findUnique({ where: { id } });
      if (!row || row.status !== "pending" || row.expiresAt.getTime() <= now) {
        return null;
      }
      return toDeviceAuthRequest(await tx.deviceAuthRequest.update({
        where: { id },
        data: { status: "approved", userId },
      }));
    });
  }

  async denyDeviceAuthRequest(id: string, now: number): Promise<DeviceAuthRequestRow | null> {
    return await this.prisma.$transaction(async (tx) => {
      const row = await tx.deviceAuthRequest.findUnique({ where: { id } });
      if (!row || row.status !== "pending" || row.expiresAt.getTime() <= now) {
        return null;
      }
      return toDeviceAuthRequest(await tx.deviceAuthRequest.update({
        where: { id },
        data: { status: "denied" },
      }));
    });
  }

  async consumeDeviceAuthRequest(id: string, now: number): Promise<DeviceAuthRequestRow | null> {
    return await this.prisma.$transaction(async (tx) => {
      const row = await tx.deviceAuthRequest.findUnique({ where: { id } });
      if (!row || row.status !== "approved" || row.expiresAt.getTime() <= now) {
        return null;
      }
      return toDeviceAuthRequest(await tx.deviceAuthRequest.update({
        where: { id },
        data: { status: "consumed" },
      }));
    });
  }
}

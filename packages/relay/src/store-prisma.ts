import { Prisma, PrismaClient } from "@prisma/client";
import type { KeyGrant, RegistrySession } from "@cadre/protocol";
import { generateInviteCode } from "./crypto.js";
import type { InviteRow, MachineRow, RelayStore, ShareRow, UserRow } from "./store.js";

type PrismaUserRow = {
  id: string;
  publicKey: string;
  displayName: string;
  isAdmin: boolean;
};

type PrismaMachineRow = {
  id: string;
  publicKey: string;
  name: string;
  ownerUserId: string;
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
  class: string;
  status: string;
  encryptedMeta: string;
  updatedAt: Date;
};

const INVITE_CODE_ATTEMPTS = 5;
const TRANSACTION_ATTEMPTS = 5;

function toUser(user: PrismaUserRow): UserRow {
  return {
    id: user.id,
    publicKey: user.publicKey,
    displayName: user.displayName,
    isAdmin: user.isAdmin,
  };
}

function toMachine(machine: PrismaMachineRow): MachineRow {
  return {
    id: machine.id,
    publicKey: machine.publicKey,
    name: machine.name,
    ownerUserId: machine.ownerUserId,
    lastSeenAt: machine.lastSeenAt.getTime(),
  };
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

function toSessionClass(value: string): RegistrySession["class"] {
  if (value === "app-managed" || value === "human-started") {
    return value;
  }
  throw new Error(`Invalid session class: ${value}`);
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
    class: toSessionClass(session.class),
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

  async listShares(machineId: string): Promise<ShareRow[]> {
    return (await this.prisma.share.findMany({ where: { machineId } })).map(toShare);
  }
  async listUsers(): Promise<UserRow[]> {
    return (await this.prisma.user.findMany({ orderBy: { createdAt: "asc" } })).map(toUser);
  }

  constructor(private readonly prisma: PrismaClient) {}

  async bootstrapAdmin(
    publicKey: string,
    displayName: string,
  ): Promise<UserRow | null> {
    let lastConflictError: Prisma.PrismaClientKnownRequestError | undefined;

    for (let attempt = 0; attempt < TRANSACTION_ATTEMPTS; attempt += 1) {
      try {
        return await this.prisma.$transaction(
          async (tx) => {
            const userCount = await tx.user.count();
            if (userCount !== 0) {
              return null;
            }

            const user = await tx.user.create({
              data: {
                publicKey,
                displayName,
                isAdmin: true,
              },
            });
            return toUser(user);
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
    const user = await this.prisma.user.findUnique({
      where: { publicKey },
    });
    return user === null ? null : toUser(user);
  }

  async findUserById(userId: string): Promise<UserRow | null> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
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
    const user = await this.prisma.user.create({
      data: {
        publicKey,
        displayName,
        isAdmin: false,
      },
    });
    return toUser(user);
  }

  async createMachine(
    publicKey: string,
    name: string,
    ownerUserId: string,
  ): Promise<MachineRow> {
    const machine = await this.prisma.machine.create({
      data: {
        publicKey,
        name,
        ownerUserId,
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

  async upsertSession(session: RegistrySession): Promise<void> {
    await this.prisma.session.upsert({
      where: { id: session.sessionId },
      create: {
        id: session.sessionId,
        machineId: session.machineId,
        class: session.class,
        status: session.status,
        encryptedMeta: session.encryptedMeta,
        updatedAt: new Date(session.updatedAt),
      },
      update: {
        machineId: session.machineId,
        class: session.class,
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
      machineId_scope_sessionId_granteeUserId: {
        machineId: grant.machineId, scope: grant.scope,
        sessionId: grant.sessionId ?? "", granteeUserId: grant.granteeUserId,
      },
    };
    const data = {
      machineId: grant.machineId, scope: grant.scope, sessionId: grant.sessionId ?? "",
      granteeUserId: grant.granteeUserId, boxedKey: grant.boxedKey, nonce: grant.nonce,
      senderPublicKey: grant.senderPublicKey,
    };
    await this.prisma.keyGrant.upsert({ where, create: data, update: data });
  }

  async listKeyGrants(machineId: string, granteeUserId: string): Promise<KeyGrant[]> {
    const rows = await this.prisma.keyGrant.findMany({ where: { machineId, granteeUserId } });
    return rows.map((row) => ({
      scope: row.scope === "machine" ? ("machine" as const) : ("session" as const),
      machineId: row.machineId,
      sessionId: row.sessionId === "" ? undefined : row.sessionId,
      granteeUserId: row.granteeUserId,
      boxedKey: row.boxedKey, nonce: row.nonce, senderPublicKey: row.senderPublicKey,
    }));
  }
}

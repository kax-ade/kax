import { randomUUID } from "node:crypto";
import type { KeyGrant, RegistrySession } from "@cadre/protocol";
import { generateInviteCode } from "./crypto.js";

export type UserRow = {
  id: string;
  publicKey: string;
  displayName: string;
  isAdmin: boolean;
  email?: string;
  passwordHash?: string;
  emailVerifiedAt?: number;
  createdAt?: number;
};

export type MachineRow = {
  id: string;
  publicKey: string;
  name: string;
  ownerUserId: string;
  lastSeenAt: number;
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

export interface RelayStore {
  listUsers(): Promise<UserRow[]>;

  bootstrapAdmin(publicKey: string, displayName: string): Promise<UserRow | null>;
  findUserByPublicKey(publicKey: string): Promise<UserRow | null>;
  findUserById(userId: string): Promise<UserRow | null>;
  findMachineByPublicKey(publicKey: string): Promise<MachineRow | null>;
  findMachine(machineId: string): Promise<MachineRow | null>;
  isAdmin(userId: string): Promise<boolean>;
  createUser(publicKey: string, displayName: string): Promise<UserRow>;
  createMachine(publicKey: string, name: string, ownerUserId: string): Promise<MachineRow>;
  createInvite(kind: InviteKind, createdByUserId: string, expiresAt: number): Promise<InviteRow>;
  consumeInvite(code: string, kind: InviteKind, now: number): Promise<InviteRow | null>;
  touchMachine(machineId: string, lastSeenAt: number): Promise<void>;
  listMachines(): Promise<MachineRow[]>;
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
  listShares(machineId: string): Promise<ShareRow[]>;
  findUserByEmail(email: string): Promise<UserRow | null>;
  createUserWithPassword(input: {
    email: string;
    passwordHash: string;
    displayName: string;
    publicKey: string;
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
}

export class InMemoryRelayStore implements RelayStore {
  private static shareKey(machineId: string, userId: string): string {
    return `${machineId}\0${userId}`;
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

  async listShares(machineId: string): Promise<ShareRow[]> {
    return [...this.shares.values()]
      .filter((row) => row.machineId === machineId)
      .map((row) => ({ ...row }));
  }
  async listUsers(): Promise<UserRow[]> {
    return [...this.users.values()].map((user) => ({ ...user }));
  }

  private readonly users = new Map<string, UserRow>();
  private readonly machines = new Map<string, MachineRow>();
  private readonly invites = new Map<string, InviteRow>();
  private readonly sessions = new Map<string, RegistrySession>();
  private readonly keyGrants = new Map<string, KeyGrant>();
  private readonly devices = new Map<string, DeviceRow>();
  private readonly emailVerifications = new Map<string, EmailVerificationRow>();
  private readonly refreshTokens = new Map<string, RefreshTokenRow>();

  private static grantKey(grant: Pick<KeyGrant, "machineId" | "scope" | "sessionId" | "granteeUserId">): string {
    return [grant.machineId, grant.scope, grant.sessionId ?? "", grant.granteeUserId].join("\0");
  }

  async bootstrapAdmin(publicKey: string, displayName: string): Promise<UserRow | null> {
    if (this.users.size > 0) return null;

    const user: UserRow = {
      id: randomUUID(),
      publicKey,
      displayName,
      isAdmin: true,
    };
    this.users.set(user.id, user);
    return user;
  }

  async findUserByPublicKey(publicKey: string): Promise<UserRow | null> {
    return [...this.users.values()].find((user) => user.publicKey === publicKey) ?? null;
  }

  async findUserById(userId: string): Promise<UserRow | null> {
    const user = this.users.get(userId);
    return user ? { ...user } : null;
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
      publicKey,
      displayName,
      isAdmin: false,
    };
    this.users.set(user.id, user);
    return user;
  }

  async findUserByEmail(email: string): Promise<UserRow | null> {
    const user = [...this.users.values()].find((u) => u.email === email);
    return user ? { ...user } : null;
  }

  async createUserWithPassword(input: { email: string; passwordHash: string; displayName: string; publicKey: string; emailVerifiedAt?: number }): Promise<UserRow> {
    const user: UserRow = {
      id: randomUUID(), email: input.email, passwordHash: input.passwordHash,
      displayName: input.displayName, publicKey: input.publicKey,
      isAdmin: false, createdAt: Date.now(),
      ...(input.emailVerifiedAt !== undefined ? { emailVerifiedAt: input.emailVerifiedAt } : {}),
    };
    this.users.set(user.id, user);
    return { ...user };
  }

  async setUserEmailVerified(userId: string, now: number): Promise<UserRow | null> {
    const user = this.users.get(userId);
    if (!user) return null;
    user.emailVerifiedAt = now;
    return { ...user };
  }

  async createMachine(publicKey: string, name: string, ownerUserId: string): Promise<MachineRow> {
    const machine: MachineRow = {
      id: randomUUID(),
      publicKey,
      name,
      ownerUserId,
      lastSeenAt: Date.now(),
    };
    this.machines.set(machine.id, machine);
    return machine;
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

  async revokeRefreshToken(tokenHash: string, now: number): Promise<RefreshTokenRow | null> {
    const row = this.refreshTokens.get(tokenHash);
    if (!row) return null;
    row.revokedAt = now;
    return { ...row };
  }
}

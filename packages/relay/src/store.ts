import { randomUUID } from "node:crypto";
import type { KeyGrant, RegistrySession } from "@cadre/protocol";
import { generateInviteCode } from "./crypto.js";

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

export type WorkspaceRow = {
  id: string;
  name: string;
  createdAt: number;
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
  renameWorkspace(workspaceId: string, name: string): Promise<WorkspaceRow | null>;
  deleteWorkspace(workspaceId: string): Promise<boolean>;
  upsertWorkspaceMember(input: { workspaceId: string; userId: string; role: WorkspaceRole }): Promise<WorkspaceMemberRow>;
  findWorkspaceMember(workspaceId: string, userId: string): Promise<WorkspaceMemberRow | null>;
  listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMemberRow[]>;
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

  async listShares(machineId: string): Promise<ShareRow[]> {
    return [...this.shares.values()]
      .filter((row) => row.machineId === machineId)
      .map((row) => ({ ...row }));
  }
  async listUsers(): Promise<UserRow[]> {
    return [...this.users.values()].map((user) => this.copyUser(user));
  }

  private readonly users = new Map<string, UserRow>();
  private readonly machines = new Map<string, MachineRow>();
  private readonly invites = new Map<string, InviteRow>();
  private readonly sessions = new Map<string, RegistrySession>();
  private readonly keyGrants = new Map<string, KeyGrant>();
  private readonly devices = new Map<string, DeviceRow>();
  private readonly recoveryWraps = new Map<string, UserRecoveryWrapRow>();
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

  private static grantKey(grant: Pick<KeyGrant, "machineId" | "scope" | "sessionId" | "granteeUserId">): string {
    return [grant.machineId, grant.scope, grant.sessionId ?? "", grant.granteeUserId].join("\0");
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

    invite.usedByUserId = userId;
    await this.upsertWorkspaceMember({ workspaceId: invite.workspaceId, userId, role: invite.role });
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

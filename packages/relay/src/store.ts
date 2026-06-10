import { randomUUID } from "node:crypto";
import type { RegistrySession } from "@cadre/protocol";
import { generateInviteCode } from "./crypto.js";

export type UserRow = {
  id: string;
  publicKey: string;
  displayName: string;
  isAdmin: boolean;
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

export interface RelayStore {
  bootstrapAdmin(publicKey: string, displayName: string): Promise<UserRow | null>;
  findUserByPublicKey(publicKey: string): Promise<UserRow | null>;
  findMachineByPublicKey(publicKey: string): Promise<MachineRow | null>;
  isAdmin(userId: string): Promise<boolean>;
  createUser(publicKey: string, displayName: string): Promise<UserRow>;
  createMachine(publicKey: string, name: string, ownerUserId: string): Promise<MachineRow>;
  createInvite(kind: InviteKind, createdByUserId: string, expiresAt: number): Promise<InviteRow>;
  consumeInvite(code: string, kind: InviteKind, now: number): Promise<InviteRow | null>;
  touchMachine(machineId: string, lastSeenAt: number): Promise<void>;
  listMachines(): Promise<MachineRow[]>;
  upsertSession(session: RegistrySession): Promise<void>;
  removeSession(sessionId: string): Promise<void>;
  listSessions(machineId: string): Promise<RegistrySession[]>;
}

export class InMemoryRelayStore implements RelayStore {
  private readonly users = new Map<string, UserRow>();
  private readonly machines = new Map<string, MachineRow>();
  private readonly invites = new Map<string, InviteRow>();
  private readonly sessions = new Map<string, RegistrySession>();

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

  async findMachineByPublicKey(publicKey: string): Promise<MachineRow | null> {
    return [...this.machines.values()].find((machine) => machine.publicKey === publicKey) ?? null;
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

  async listSessions(machineId: string): Promise<RegistrySession[]> {
    return [...this.sessions.values()]
      .filter((session) => session.machineId === machineId)
      .map((row) => ({ ...row }));
  }
}

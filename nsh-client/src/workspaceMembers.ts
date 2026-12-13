import { signal } from "nsh";
import type { RelayFleetClient } from "kax-native";
import type { MachinePermissionsResponse, RedeemableRole, WorkspaceMemberInfo } from "../../packages/protocol/src/relay";
import { canManageWorkspace } from "./workspaceTrust";
import type { SharedWorkspace } from "./projects";
import type { RemoteMachineInfo } from "./types";

type Client = Pick<RelayFleetClient, "relayUrl" | "relayUserId" | "workspaceMembers" |
  "relayDirectory" | "machinePermissions" | "changeWorkspaceMember">;
type Reach = {users:Map<string,string[]>; readable:number; notOwned:number; unreadable:number};
type RelayUserInfo = Pick<WorkspaceMemberInfo, "userId" | "displayName">;

export function memberRoster(client: Client, current: () => SharedWorkspace | undefined,
  machines: () => RemoteMachineInfo[], refresh: () => Promise<void>) {
  const id = current()?.workspaceId;
  const url = client.relayUrl;
  const user = client.relayUserId;
  const rows = signal<WorkspaceMemberInfo[] | null>(null);
  const directory = signal<RelayUserInfo[] | null>(null);
  const failure = signal("");
  const busy = signal(false);
  const directoryError = signal(false);
  const access = signal<Reach | null>(null);
  const relinquished = signal(false);
  let version = 0;
  let closed = false;
  const active = () => !closed && !!id && current()?.workspaceId === id &&
    !!url && !!user && client.relayUrl === url && client.relayUserId === user;
  const manage = () => active() && !relinquished() && canManageWorkspace(current()!);
  const candidates = () => {
    if (!manage() || !rows()) return [];
    const known = new Set(rows()!.map(row=>row.userId));
    return (directory() ?? []).filter(p=>!known.has(p.userId));
  };
  async function load() {
    if (!active()) return;
    const mine = ++version;
    const live = () => mine === version && active();
    failure.set("");
    directoryError.set(false);
    directory.set(null);
    const roster = async () => {
      try {
        const next = JSON.parse(await client.workspaceMembers(id!));
        if (!Array.isArray(next) || next.some(m=>!m?.userId || typeof m.createdAt !== "string")) {
          throw new Error("Invalid member list.");
        }
        if (live()) rows.set(next);
      } catch (err) {
        if (live()) {
          rows.set(null);
          failure.set(String(err));
        }
      }
    };
    const people = async () => {
      if (!manage()) return;
      try {
        const next = JSON.parse(await client.relayDirectory());
        if (!Array.isArray(next) || next.some(p=>!p?.userId || typeof p.displayName !== "string")) {
          throw new Error("Invalid directory.");
        }
        if (live() && manage()) directory.set(next);
      } catch {
        if (live() && manage()) directoryError.set(true);
      }
    };
    void people();
    await roster();
  }
  let reachVersion = 0;
  async function reach() {
      if (!active()) return;
      const mine = ++reachVersion;
      access.set(null);
      const result:Reach = {users:new Map(),readable:0,notOwned:0,unreadable:0};
      const reports = await Promise.allSettled(machines().map(async machine => {
        const report:MachinePermissionsResponse | null = JSON.parse(await client.machinePermissions(machine.machineId,url!,user!));
        if (report !== null && (report.machineId !== machine.machineId || !Array.isArray(report.users) ||
            report.users.some(m=>!m?.userId || !["read","write","none"].includes(m.effective)))) {
          throw new Error("Invalid permissions report.");
        }
        return {machine,report};
      }));
      if (mine !== reachVersion || !active()) return;
      for (const response of reports) {
        if (response.status === "rejected") { result.unreadable++; continue; }
        const {machine,report} = response.value;
        if (!report) { result.notOwned++; continue; }
        result.readable++;
        for (const member of report.users) {
          if (member.effective !== "write" && member.effective !== "read") continue;
          const list = result.users.get(member.userId) ?? [];
          list.push((machine.name || machine.machineId) + " (" + member.effective + ")");
          result.users.set(member.userId,list);
        }
      }
      access.set(result);
  }
  async function change(person:string, role:RedeemableRole | null, adding=false) {
    if (!manage() || busy() || !rows()) return;
    const row = rows()!.find(r=>r.userId===person);
    if (adding ? !role || !candidates().some(p=>p.userId===person) : !row || row.role === "owner") return;
    busy.set(true);
    failure.set("");
    try {
      await client.changeWorkspaceMember(id!, person, role, adding, url!, user!);
      if (!active()) return;
      if (person === user) {
        if (role !== "admin") {
          relinquished.set(true);
          if (!role) rows.set(null);
        }
        await refresh();
        if (!role) return;
      }
      if (active()) {
        void reach();
        await load();
      }
    } catch (err) {
      if (active()) failure.set(String(err));
    } finally {
      busy.set(false);
    }
  }
  return {rows, directory, directoryError, failure, busy, access, candidates, manage, user,
    change, load, reach, close:()=>{closed=true;}};
}

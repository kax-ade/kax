import { signal } from "nsh";
import type { RelayFleetClient } from "kax-native";
import type { MachinePermission, MachinePermissionsResponse, MachinePermissionSetting, WorkspaceRole } from "../../packages/protocol/src/relay";

type Change = {shared:boolean} | {role:WorkspaceRole;value:MachinePermission} | {userId:string;permission:MachinePermissionSetting};
type Client = Pick<RelayFleetClient, "relayUrl"|"relayUserId"|"machinePermissions"|"setMachinePermissions">;

export function machineGrants(client:Client,id:string,active:()=>boolean,privateWorkspace:(id:string)=>boolean,
  refresh:()=>Promise<void>) {
  const url = client.relayUrl;
  const user = client.relayUserId;
  const report = signal<MachinePermissionsResponse|null>(null);
  const refused = signal(false);
  const busy = signal(false);
  const failure = signal("");
  let closed = false;
  const live = () => !closed && !!url && !!user && active() && client.relayUrl===url && client.relayUserId===user;
  const needsSignature = () => report()?.trustMode==="private" || (!!report()?.workspaceId && privateWorkspace(report()!.workspaceId!));
  const locked = () => !live() || busy() || !report() || refused() || needsSignature();
  async function read() {
    const next:MachinePermissionsResponse|null = JSON.parse(await client.machinePermissions(id,url!,user!));
    if (!live()) return;
    if (next && (next.machineId!==id || !Array.isArray(next.users) || !next.roles)) throw new Error("Invalid machine permissions.");
    refused.set(next===null);
    report.set(next);
  }
  async function load() {
    if (!live() || busy()) return;
    busy.set(true);
    failure.set("");
    try { await read(); }
    catch (err) {if (live()) failure.set(String(err));}
    finally {busy.set(false);}
  }
  async function write(change:Change) {
    const current = report();
    if (locked() || !current) return;
    if ("role" in change && !current.workspaceId) return;
    if ("userId" in change && !current.users.some(p=>p.userId===change.userId)) return;
    const patch = "role" in change ? {roles:{...current.roles,[change.role]:change.value}} : change;
    busy.set(true);
    failure.set("");
    try {
      await client.setMachinePermissions(id,JSON.stringify(patch),url!,user!);
      if (!live()) return;
      // Do not keep an editable stale grid when the post-save read fails.
      report.set(null);
      // The access cache has its own error state. It cannot undo a committed
      // permission change, and a refresh failure is not a failed save.
      void refresh().catch(()=>{});
      await read();
    } catch (err) {
      if (live()) failure.set(String(err));
    } finally {busy.set(false);}
  }
  return {load,write,report,refused,busy,locked,live,needsSignature,failure,close:()=>{closed=true;}};
}

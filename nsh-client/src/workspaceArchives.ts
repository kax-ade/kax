import { computed, signal } from "nsh";
import type { RelayFleetClient } from "kax-native";
import type { WorkspaceArchiveSettingsRequest, WorkspaceArchiveSettingsResponse,
  WorkspaceArchiveSummary, WorkspaceArchivesResponse } from "../../packages/protocol/src/relay";

type Client = Pick<RelayFleetClient,"workspaceArchiveSettings"|"workspaceArchives"|"deleteArchive"|"relayUrl"|"relayUserId">;
type ForkClient=Pick<RelayFleetClient,"archiveMachineKey"|"forkArchive"|"viewArchive"|"saveAtif">;
type Machine={machineId:string;name:string;online?:boolean};
export type StorageChoice = "distributed"|"encrypted"|"raw";
const MiB = 1024 * 1024;
export function storageBytes(n:number) {
  if (n < 1024) return n+" B";
  if (n < MiB) return Number((n/1024).toFixed(1))+" KB";
  if (n < 1024*MiB) return Number((n/MiB).toFixed(1))+" MB";
  return Number((n/MiB/1024).toFixed(2))+" GB";
}

export function workspaceArchives(client:Client & Partial<ForkClient>,id:string,active:()=>boolean,canEdit:()=>boolean,
  machines:()=>Machine[]=()=>[]) {
  const url = client.relayUrl;
  const user = client.relayUserId;
  const settings = signal<WorkspaceArchiveSettingsResponse | null>(null);
  const inventory = signal<WorkspaceArchivesResponse | null>(null);
  const mode = signal<StorageChoice>("distributed");
  const quota = signal("0");
  const days = signal("0");
  const changed = signal(false);
  const loading = signal(false);
  const saving = signal(false);
  const failure = signal("");
  const inventoryError = signal("");
  const saved = signal(false);
  const confirmation = signal<"raw"|"encrypted"|null>(null);
  const deleting=signal<WorkspaceArchiveSummary|null>(null);
  const deleteBusy=signal(false);
  const deleteError=signal("");
  let closed = false;
  const live = () => !closed && active() && !!url && !!user && client.relayUrl===url && client.relayUserId===user;
  const forking=signal<WorkspaceArchiveSummary|null>(null);
  const viewing=signal<WorkspaceArchiveSummary|null>(null);
  const forkBusy=signal(false),forkError=signal(""),forked=signal("");
  const targetId=signal(""),cwd=signal("");
  const pinRevision=signal(0);
  const refreshPins=()=>pinRevision.update(n=>n+1);
  const targets=computed(()=>{
    pinRevision();
    if(!inventory() || !live()) return [];
    return machines().map(m=>({...m,key:client.archiveMachineKey?.(m.machineId)??""}));
  });
  const eligible=(row:WorkspaceArchiveSummary)=>row.hasSealedChunks?targets().filter(m=>m.key):targets();
  const forkTargets=()=>forking()?eligible(forking()!):[];
  const selected=()=>forkTargets().find(m=>m.machineId===targetId());
  const occupied=()=>!!viewing() || !!forking() || forkBusy() || !!deleting() || !!confirmation() || saving() || loading();
  const editable = () => live() && canEdit() && !!settings() && !saving() && !loading() && !deleting() && !forking() && !forkBusy() && !viewing();
  function view(row:WorkspaceArchiveSummary){
    if(live() && !occupied() && inventory()?.archives.includes(row)) {
      refreshPins();
      viewing.set(row);
    }
  }
  async function read(row:WorkspaceArchiveSummary,step:number,portable:boolean,shares:string[]=[]) {
    if(!live() || !client.viewArchive || row!==viewing()) throw Error("Relay disconnected.");
    const raw=await client.viewArchive(JSON.stringify({id:row.id,sessionId:row.sessionId,workspaceId:id,
      machineId:row.machineId,step,portable,shares}),url!,user!);
    if(!live() || row!==viewing()) throw Error("Relay disconnected.");
    return raw;
  }
  async function saveAtif(row:WorkspaceArchiveSummary,document:string) {
    if(!live() || !client.saveAtif || row!==viewing()) throw Error("Relay disconnected.");
    return client.saveAtif(row.sessionId,document);
  }
  function requestFork(row:WorkspaceArchiveSummary) {
    if(!live() || occupied() || !inventory()?.archives.includes(row)) return;
    const first=eligible(row)[0];
    if(!first) return;
    targetId.set(first.machineId);
    cwd.set("");
    forked.set("");
    forkError.set("");
    forking.set(row);
  }
  function cancelFork(){if(!forkBusy() || !live()) forking.set(null);}
  async function confirmFork() {
    const row=forking(), machine=selected();
    if(!row || !machine || !live() || forkBusy() || !client.forkArchive || !inventory()?.archives.includes(row)) return;
    forkBusy.set(true);
    forkError.set("");
    try {
      const result=await client.forkArchive(JSON.stringify({id:row.id,sessionId:row.sessionId,workspaceId:id,
        machineId:row.machineId,targetMachineId:machine.machineId,targetKey:machine.key,cwd:cwd().trim()}),url!,user!);
      if(live() && forking()===row) {
        forked.set(result);
        forking.set(null);
      }
    } catch(err) {
      if(live() && forking()===row) forkError.set(err instanceof Error?err.message:String(err));
    } finally {
      if(!live()) forking.set(null);
      forkBusy.set(false);
    }
  }
  const owns=(row:WorkspaceArchiveSummary)=>live() && row.ownerUserId===user && row.workspaceId===id &&
    !!row.sessionId && inventory()?.archives.includes(row);
  function requestDelete(row:WorkspaceArchiveSummary) {
    if(!owns(row) || occupied()) return;
    deleteError.set("");
    deleting.set(row);
  }
  function cancelDelete() {
    if(!deleteBusy()) deleting.set(null);
  }
  async function confirmDelete() {
    const row=deleting(),list=inventory();
    if(!list || !row || !owns(row) || deleteBusy()) return;
    deleteBusy.set(true);
    deleteError.set("");
    try {
      const result=JSON.parse(await client.deleteArchive(row.sessionId,url!,user!));
      if(result.deleted!==true || result.sessionId!==row.sessionId) throw Error("The relay did not confirm archive deletion.");
      if(!owns(row) || inventory()!==list) return;
      inventory.set({...list,archives:list.archives.filter(a=>a!==row),
        totalBytes:Math.max(0,list.totalBytes-row.totalBytes)});
      deleting.set(null);
    } catch(err) {
      if(owns(row)) deleteError.set(err instanceof Error?err.message:String(err));
    } finally {
      if(!owns(row) || inventory()!==list) deleting.set(null);
      deleteBusy.set(false);
    }
  }
  const current = ():StorageChoice => settings()?.archiveEnabled ? settings()!.archiveMode : "distributed";
  const rawBlocked = () => current()!=="raw" && (current()==="encrypted" || !inventory() ||
    inventory()!.archives.some(a=>a.hasSealedChunks));
  const total = () => Math.max(inventory()?.totalBytes ?? 0,
    inventory()?.archives.reduce((sum,a)=>sum+a.totalBytes,0) ?? 0);
  function seed(raw:string) {
    const policy:WorkspaceArchiveSettingsResponse = JSON.parse(raw);
    if (policy.id!==id || !["raw","encrypted"].includes(policy.archiveMode)) throw new Error("Invalid archive settings.");
    settings.set(policy);
    mode.set(current());
    quota.set(String(Number((policy.archiveQuotaBytes/MiB).toFixed(2))));
    days.set(String(policy.archiveRetentionDays));
    changed.set(false);
  }
  async function load() {
    if (!live() || occupied()) return;
    loading.set(true);
    forked.set("");
    failure.set("");
    saved.set(false);
    inventory.set(null);
    inventoryError.set("");
    try {
      const [policy,report] = await Promise.allSettled([
        client.workspaceArchiveSettings(id,null,url!,user!),client.workspaceArchives(id,url!,user!),
      ]);
      if (!live()) return;
      if (policy.status==="rejected") throw policy.reason;
      seed(policy.value);
      try {
        if (report.status==="rejected") throw report.reason;
        const result:WorkspaceArchivesResponse = JSON.parse(report.value);
        if (!Array.isArray(result.archives) || result.archives.some(a=>a.workspaceId!==id ||
            typeof a.hasSealedChunks!=="boolean")) throw new Error("Invalid archive inventory.");
        inventory.set(result);
      } catch (err) {inventoryError.set(String(err));}
    } catch (err) {
      if (live()) {settings.set(null);failure.set(String(err));}
    } finally {loading.set(false);}
  }
  const bytes = () => changed() ? Math.round(Number(quota())*MiB) : settings()?.archiveQuotaBytes ?? 0;
  function valid() {
    return /^\d+$/.test(days()) && Number.isSafeInteger(Number(days())) &&
      (!changed() || (/^\d+(\.\d+)?$/.test(quota()) && Number.isSafeInteger(bytes()) && (bytes()>0 || Number(quota())===0)));
  }
  async function save(consent=false) {
    if (!editable() || !valid() || (mode()==="raw" && rawBlocked())) return;
    const next = mode();
    const ask = next==="raw" && current()!=="raw" ? "raw" :
      next==="encrypted" && current()==="raw" ? "encrypted" : null;
    if (ask && (!consent || confirmation()!==ask)) {
      confirmation.set(ask);
      return;
    }
    if (consent && !ask) return;
    const patch:WorkspaceArchiveSettingsRequest = {
      archiveEnabled:next!=="distributed",
      ...(next==="distributed" ? {} : {archiveMode:next}),
      archiveRetentionDays:Number(days()),
      ...(changed() ? {archiveQuotaBytes:bytes()} : {}),
    };
    saving.set(true);
    saved.set(false);
    confirmation.set(null);
    failure.set("");
    try {
      const result = await client.workspaceArchiveSettings(id,JSON.stringify(patch),url!,user!);
      if (live()) {seed(result);saved.set(true);}
    } catch (err) {if (live()) failure.set(String(err));}
    finally {saving.set(false);}
  }
  return {settings, inventory, mode, quota, days, changed, loading, saving, failure, inventoryError, saved,
    owns,deleting,deleteBusy,deleteError,requestDelete,cancelDelete,confirmDelete,
    viewing,view,read,saveAtif,canExport:!!client.saveAtif,
    live,occupied,forking,forkBusy,forkError,forked,targetId,cwd,eligible,forkTargets,selected,refreshPins,requestFork,cancelFork,confirmFork,
    confirmation, editable, current, rawBlocked, total, bytes, load, valid, save, close:()=>{closed=true;}};
}

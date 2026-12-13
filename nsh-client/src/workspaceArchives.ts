import { signal } from "nsh";
import type { RelayFleetClient } from "kax-native";
import type { WorkspaceArchiveSettingsRequest, WorkspaceArchiveSettingsResponse,
  WorkspaceArchivesResponse } from "../../packages/protocol/src/relay";

type Client = Pick<RelayFleetClient,"workspaceArchiveSettings"|"workspaceArchives"|"relayUrl"|"relayUserId">;
export type StorageChoice = "distributed"|"encrypted"|"raw";
const MiB = 1024 * 1024;
export function storageBytes(n:number) {
  if (n < 1024) return n+" B";
  if (n < MiB) return Number((n/1024).toFixed(1))+" KB";
  if (n < 1024*MiB) return Number((n/MiB).toFixed(1))+" MB";
  return Number((n/MiB/1024).toFixed(2))+" GB";
}

export function workspaceArchives(client:Client,id:string,active:()=>boolean,canEdit:()=>boolean) {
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
  let closed = false;
  const live = () => !closed && active() && !!url && !!user && client.relayUrl===url && client.relayUserId===user;
  const editable = () => live() && canEdit() && !!settings() && !saving() && !loading();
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
    if (!live() || loading() || saving() || confirmation()) return;
    loading.set(true);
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
    confirmation, editable, current, rawBlocked, total, bytes, load, valid, save, close:()=>{closed=true;}};
}

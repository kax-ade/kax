import { signal, type Storage } from "nsh";
import {
  clearDraft, draftIsDurable, draftTextOverflows, durableDrafts, emptyDrafts,
  loadDrafts, persistableDrafts, putDraft, type DraftChat,
} from "../../packages/client/src/store/drafts";
import type { PermissionModeName, VendorName } from "./types";
import { isEffortWord } from "../../packages/client/src/components/effort";

export type DraftStorage = Pick<typeof Storage,"getItem"|"setItem">;
const key = "kax.drafts.v1";

export function draftRecovery(scope:()=>string, storage?:DraftStorage) {
  const rows = signal(emptyDrafts());
  const error = signal(false);
  const current = () => rows()[scope()];
  const removed = new Set<string>();
  const forgotten:((id:string)=>boolean)[]=[];
  let loaded = false;
  let readable = true;
  const ready = (async()=>{
    try {
      const saved = storage && await storage.getItem(key);
      if (!saved) return;
      let restored = durableDrafts(loadDrafts(JSON.parse(saved)));
      for (const id of Object.keys(restored)) {
        try {
          const parts=JSON.parse(id);
          if (Array.isArray(parts) && parts.length===3 && parts.every(value=>typeof value==="string")) continue;
        } catch { /* Invalid scope in a saved draft. */ }
        restored=clearDraft(restored,id);
      }
      for (const id of Object.keys(restored)) {
        if (removed.has(id) || forgotten.some(matches=>matches(id))) restored=clearDraft(restored,id);
      }
      for (const [id,draft] of Object.entries(rows())) restored = putDraft(restored,id,draft);
      rows.set(restored);
    } catch {
      // Never overwrite unread drafts with a partial set after a failed load.
      readable = false;
      error.set(true);
    }
    finally { loaded = true; removed.clear(); forgotten.length=0; }
  })();
  let writes = ready;
  let revision = 0;
  function save() {
    if (!storage) return;
    const version = ++revision;
    writes = writes.then(async()=>{
      if (!readable || revision!==version) return;
      try {
        await storage.setItem(key,JSON.stringify(persistableDrafts(rows())));
        error.set(false);
      } catch { error.set(true); }
    });
  }
  function patch(diff:Partial<DraftChat>) {
    const id=scope();
    const previous=rows()[id];
    rows.set(putDraft(rows(),id,diff));
    if (draftIsDurable(previous) || draftIsDurable(rows()[id]) || !loaded) save();
  }
  function clear(id=scope()) {
    if (!loaded) removed.add(id);
    const durable=draftIsDurable(rows()[id]);
    rows.set(clearDraft(rows(),id));
    if (!loaded || durable) save();
  }
  function forget(matches:(id:string)=>boolean) {
    if (!loaded) {
      forgotten.push(matches);
      save();
    }
    for (const id of Object.keys(rows())) if (matches(id)) clear(id);
  }
  const text = Object.assign(()=>current()?.text ?? "",{set:(text:string)=>patch({text})});
  const model = Object.assign(()=>current()?.model ?? "default",{set:(model:string)=>patch({model})});
  const effort = Object.assign(()=>{
    const saved=current()?.effort;
    return isEffortWord(saved)?saved:undefined;
  },{set:(effort:string)=>patch({effort})});
  const unsupported = () => {
    const value=current()?.vendor;
    return value!==undefined && value!=="claude" && value!=="codex" && value!=="gemini";
  };
  const vendor = Object.assign(():VendorName=>{
    switch (current()?.vendor) {
      case "codex": return "codex";
      case "gemini": return "gemini";
      default: return "claude";
    }
  },{set:(next:VendorName)=>patch(!unsupported() && next===vendor()?{vendor:next}:{vendor:next,effort:undefined})});
  const permission = Object.assign(():PermissionModeName=>{
    const mode=current()?.permissionMode;
    switch (mode) {
      case "auto": return "auto";
      case "bypass": return "bypass";
      case "plan": return "plan";
      default: return "ask";
    }
  },{set:(permissionMode:PermissionModeName)=>patch({permissionMode})});
  function choice() {
    const draft=current();
    if (!draft?.projectKey && !draft?.path && !draft?.locationCleared) return null;
    return {projectKey:draft.projectKey ?? null,path:draft.path ?? ""};
  }
  function choose(projectKey:string|null,path:string) {
    patch({projectKey:projectKey ?? undefined,path:path || undefined,locationCleared:path ? undefined : true});
  }
  return {text,model,vendor,effort,unsupported,permission,choice,choose,clear,forget,error,ready,flush:()=>writes,
    hasProvider:()=>current()?.vendor!==undefined && !unsupported(),
    exists:()=>current()!==undefined,
    overflow:()=>draftIsDurable(current()) && draftTextOverflows(text())};
}

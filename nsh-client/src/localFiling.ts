import { pathKey, projectKey, projectRoot } from "./projects";
import type { KaxStore } from "./store";

/** Plan against the daemon's resolved root. A confirmation covers exactly
 * this owner and destination, including time spent in the local write queue. */
export function localFiling(store:KaxStore, machine:string, root:string, parent:string|undefined, valid:()=>boolean) {
  const local=()=>store.localProjects().filter(p=>p.machineId===machine);
  const claim=()=>{
    const rows=local();
    const folder=rows.find(p=>p.path && pathKey(p.path)===pathKey(root));
    if (!folder) return;
    const owner=projectRoot(folder,rows);
    const multiple=rows.some(p=>p.projectId!==folder.projectId &&
      (p.projectId===owner.projectId || p.parentProjectId===owner.projectId));
    return {folder,owner,multiple};
  };
  const held=claim();
  if (held && (!held.folder.projectId || !held.owner.projectId || held.owner.parentProjectId))
    throw new Error("Refresh the project list before adding this folder.");
  const label=held ? store.settings().projectNames[projectKey(held.owner)] || held.owner.name ||
    held.owner.path || held.owner.projectId! : undefined;
  const already=held && (!parent || held.owner.projectId===parent) ? held.owner.projectId : undefined;
  const unchanged=()=>{
    if (!valid() || store.daemonInfo()?.machineId!==machine) return false;
    const next=claim();
    return !next?.owner.parentProjectId && next?.folder.projectId===held?.folder.projectId && next?.owner.projectId===held?.owner.projectId &&
      next?.multiple===held?.multiple && (!parent || local().some(p=>p.projectId===parent && !p.parentProjectId));
  };
  async function submit(path:string) {
    if (!unchanged()) throw new Error("The project folders changed. Review the list and try again.");
    const result=await store.changeProject({path:held?root:path,parent},unchanged);
    if (parent && result.projectId!==parent && result.parentProjectId!==parent)
      throw new Error("The machine did not file this folder under the selected project. Refresh the project list and try again.");
    return result;
  }
  return {already,label,moveFrom:!already && held?.multiple ? label : undefined,submit};
}

import { DEFAULT_MACHINE_SESSION_VIEW, machineSessionWindowSpan } from "../../packages/client/src/store/machineSessionView";
import { pathKey, projectEntries, projectKey, projectRoot, registeredFolder, type ProjectEntry } from "./projects";
import type { KaxStore } from "./store";
import type { SessionSummary } from "./types";
import { basenameOf } from "./workspace";
import { sameRelay } from "../../packages/client/src/daemon/enrolment";
import { isCodexInternalContext } from "../../packages/client/src/components/codex-title";

export function chatTitle(s:SessionSummary, fallback?:()=>string) {
  const name=s.name?.trim();
  const title=s.title?.trim();
  const control=s.vendor==="codex" && title && isCodexInternalContext(title);
  return (control && name===title ? "" : name) || (control ? "" : title) || fallback?.() || s.sessionId.slice(0,12);
}

// Match selectBoundLocalMachineId. The loopback stamp may predate enrolment.
export function boundLocalMachine(store:Pick<KaxStore,"settings"|"relayUrl"|"shared"|"remoteMachines"|"daemonInfo">) {
  if (!store.settings().hideProjectsWithoutLocalFolder) return;
  return localBinding(store);
}

export function localBinding(store:Pick<KaxStore,"relayUrl"|"shared"|"remoteMachines"|"daemonInfo">) {
  const url=store.relayUrl();
  const workspace=store.shared.selected();
  if (!url || !workspace) return;
  const roster=new Set(store.remoteMachines().map(m=>m.machineId));
  const eligible=store.daemonInfo()?.bindings?.filter(b=>sameRelay(b.relayUrl,url) &&
    (!b.workspaceId || b.workspaceId===workspace) && (!roster.size || roster.has(b.machineId))) ?? [];
  const exact=eligible.filter(b=>b.workspaceId===workspace);
  const matches=exact.length ? exact : eligible;
  return matches.length===1 ? matches[0].machineId : undefined;
}

export function pinKey(session: SessionSummary) {
  return JSON.stringify([session.machineId, session.sessionId]);
}

export function activityTime(store: Pick<KaxStore,"transcripts">, s: SessionSummary) {
  const transcript = store.transcripts()[s.sessionId];
  const modified = Date.parse(s.modifiedAt ?? "");
  return Number.isFinite(modified) ? Math.max(modified,transcript?.liveEventAt ?? 0) :
    Math.max(Date.parse(s.startedAt ?? "") || 0, Date.parse(transcript?.history?.event.ts ?? "") || 0);
}

export function chatView(store: KaxStore, machine: string) {
  const views = store.settings().machineSessionViews;
  return Object.hasOwn(views, machine) ? views[machine] : DEFAULT_MACHINE_SESSION_VIEW;
}

export interface ProjectGroup {
  entry: ProjectEntry;
  folders: ProjectEntry["folders"];
  key: string;
  id: string;
  label: string;
  sessions: SessionSummary[];
  sessionCount: number;
  remaining: number;
  nextChat?:string;
  pages: number;
}

function folderKey(key: string, folder: ProjectEntry["root"]) {
  return JSON.stringify([key, folder.machineId, pathKey(folder.path || folder.repoRoot || "")]);
}

type FolderRoot = {path:string; folder:ProjectEntry["root"]};
function deepest(path:string, roots:FolderRoot[]) {
  const key=pathKey(path);
  let best:FolderRoot|undefined;
  for (const root of roots) {
    if (root.path && (!best || root.path.length>best.path.length) &&
      (key===root.path || key.startsWith(root.path+"/"))) best=root;
  }
  return best?.folder;
}

// Keep all checkouts in the project editor, but show only the selected
// machine's folders. An empty workspace project still has a heading.
export function sessionList(store: KaxStore, batches: Record<string, number>) {
  const projects = store.projects();
  const machine=store.sidebarMachine()?.machineId;
  const local=boundLocalMachine(store);
  const hidden=new Set<string>();
  const map = new Map<string, ProjectGroup>();
  const pinned: SessionSummary[] = [];
  const pins = new Set(store.settings().pinnedSessions);
  const selected = store.selectedSessionId();
  const now = Date.now();
  const split = (folder: ProjectEntry["root"]) =>
    chatView(store, folder.machineId || store.daemonInfo()?.machineId || "").groupBy === "folder";
  const roots = new Map<string,FolderRoot[]>();
  for (const entry of projectEntries(projects)) {
    const { root, key } = entry;
    if (local && root.sharedId && !entry.folders.some(f=>f.machineId===local)) {
      hidden.add(key);
      continue;
    }
    const here=root.sharedId ? entry.folders.filter(f=>machine && f.machineId===machine) : entry.folders;
    const folders = here.filter(folder => !split(folder));
    if (folders.length || !here.length) {
      const cwd = root.path || root.repoRoot || "";
      map.set(key, {entry, folders, key, id: root.projectId || root.id || cwd || key,
        label: root.name || basenameOf(cwd), sessions: [], sessionCount:0, remaining: 0, pages: 1});
    }
    const splitFolders=here.filter(split);
    if (splitFolders.length>1) roots.set(key,splitFolders.map(folder=>({
      path:pathKey(folder.path || folder.repoRoot || ""),folder,
    })));
    for (const folder of splitFolders) {
      const id = folderKey(key, folder);
      const name = basenameOf(folder.path || folder.repoRoot || "") || folder.name;
      map.set(id, {entry, folders: [folder], key: id, id, label:name, sessions: [], sessionCount:0, remaining: 0, pages: 1});
    }
  }
  // The registration decides project ownership. Resolve a more specific
  // display heading only within that project and on the same machine.
  const worktrees = new Map<string,FolderRoot[]>();
  function heading(root:string,s:SessionSummary,registered:ProjectEntry["root"]) {
    const paths=roots.get(root);
    if (!paths) return registered;
    const direct=deepest(s.cwd ?? "",paths) ?? (s.repoRoot ? deepest(s.repoRoot,paths) : undefined);
    if (direct) return direct;
    const key=JSON.stringify([root,s.origin,s.machineId]);
    let trees=worktrees.get(key);
    if (!trees) {
      trees=paths.flatMap(({folder})=>{
        if (!folder.projectId || folder.machineId!==s.machineId) return [];
        const listed=s.origin==="local" ? (store.worktrees.rows()[folder.projectId]??[]).map(w=>w.path) :
          s.origin==="relay" ? store.headerTree.paths(s.machineId,folder.projectId) : [];
        return listed.map(path=>({path:pathKey(path),folder}));
      });
      worktrees.set(key,trees);
    }
    return deepest(s.cwd ?? "",trees) ?? registered;
  }
  const times = new Map<SessionSummary, number>();
  const pinActivity = new Map<SessionSummary, number>();
  const newest = new Map<string,number>();
  const hiddenByWindow=new Set<string>();
  let naming=false;
  for (const s of store.filteredSessions()) {
    const folder = registeredFolder(s, projects);
    if (!folder || (folder.sharedId && s.machineId!==machine)) continue;
    const root = projectKey(projectRoot(folder, projects));
    const pin = pins.has(pinKey(s));
    if (hidden.has(root) && !pin) continue;
    const group=map.get(split(folder) ? folderKey(root,heading(root,s,folder)) : root);
    const view = chatView(store, s.machineId);
    const span = machineSessionWindowSpan(view.window);
    const created = Date.parse(s.startedAt ?? "") || 0;
    const activity = activityTime(store,s);
    // The row sort and date horizon never change heading order or counts.
    if (group) {
      group.sessionCount++;
      newest.set(group.key, Math.max(newest.get(group.key) ?? 0,activity));
    }
    if (!pin && s.sessionId !== selected) {
      if (s.titlePending) { naming=true; continue; }
      if (span!==undefined && activity<now-span) { hiddenByWindow.add(s.machineId); continue; }
    }
    times.set(s, view.sort === "created" ? created : activity);
    if (pin) {
      // Pins also keep their place in the project, ahead of unpinned chats.
      pinned.push(s);
      pinActivity.set(s,activity);
    }
    group?.sessions.push(s);
  }
  const compare = (a: SessionSummary, b: SessionSummary) =>
    Number(pinActivity.has(b))-Number(pinActivity.has(a)) || times.get(b)! - times.get(a)!;
  for (const group of map.values()) {
    group.sessions.sort(compare);
    group.pages = batches[group.key] ?? 1;
    // Keep each page a prefix of the global order. Start the next page as
    // soon as adding another row would exceed that machine's batch size.
    const counts = new Map<string, number>();
    let page = 1;
    let shown=0;
    for (const s of group.sessions) {
      if ((counts.get(s.machineId) ?? 0) >= chatView(store, s.machineId).pageSize) {
        page++;
        counts.clear();
      }
      // Selection bypasses the date filter, but only Show more opens another batch.
      if (page>group.pages) break;
      counts.set(s.machineId, (counts.get(s.machineId) ?? 0) + 1);
      shown++;
    }
    group.remaining = group.sessions.length - shown;
    if (group.remaining) group.nextChat=pinKey(group.sessions[shown]);
    group.sessions = group.sessions.slice(0,shown);
  }
  const rank = (g: ProjectGroup) => Number(store.settings().pinnedProjects.includes(g.entry.key));
  const groups=[...map.values()].sort((a,b) => rank(b) - rank(a) ||
    (newest.get(b.key) ?? 0) - (newest.get(a.key) ?? 0) ||
    a.label.localeCompare(b.label,undefined,{sensitivity:"base"}) || a.label.localeCompare(b.label));
  return {pinned: pinned.sort((a,b)=>pinActivity.get(b)!-pinActivity.get(a)!), groups,
    naming:!times.size && naming, hiddenByWindow:times.size || naming?[]:[...hiddenByWindow]};
}

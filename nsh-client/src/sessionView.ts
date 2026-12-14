import { DEFAULT_MACHINE_SESSION_VIEW, machineSessionWindowSpan } from "../../packages/client/src/store/machineSessionView";
import { pathKey, projectEntries, projectKey, projectRoot, registeredFolder, type ProjectEntry } from "./projects";
import type { KaxStore } from "./store";
import type { SessionSummary } from "./types";
import { basenameOf } from "./workspace";
import { sameRelay } from "../../packages/client/src/daemon/enrolment";
import { isCodexInternalContext } from "../../packages/client/src/components/codex-title";

export function chatTitle(s:SessionSummary) {
  const name=s.name?.trim();
  const title=s.title?.trim();
  const control=s.vendor==="codex" && title && isCodexInternalContext(title);
  return (control && name===title ? "" : name) || (control ? "" : title) || s.sessionId.slice(0,12);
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

// In the combined sidebar, a shared project can span machines with different
// preferences. Split only the checkouts whose machine requested folder mode.
// Keep the original entry intact for editing and new-chat location changes.
export function sessionList(store: KaxStore, batches: Record<string, number>) {
  const projects = store.projects();
  const local=boundLocalMachine(store);
  const hidden=new Set<string>();
  const map = new Map<string, ProjectGroup>();
  const pinned: SessionSummary[] = [];
  const pins = new Set(store.settings().pinnedSessions);
  const selected = store.selectedSessionId();
  const now = Date.now();
  const split = (folder: ProjectEntry["root"]) =>
    chatView(store, folder.machineId || store.daemonInfo()?.machineId || "").groupBy === "folder";
  for (const entry of projectEntries(projects)) {
    const { root, key } = entry;
    if (local && root.sharedId && !entry.folders.some(f=>f.machineId===local)) {
      hidden.add(key);
      continue;
    }
    const folders = entry.folders.filter(folder => !split(folder));
    if (folders.length || !entry.folders.length) {
      const cwd = root.path || root.repoRoot || "";
      map.set(key, {entry, folders, key, id: root.projectId || root.id || cwd || key,
        label: root.name || basenameOf(cwd), sessions: [], sessionCount:0, remaining: 0, pages: 1});
    }
    for (const folder of entry.folders.filter(split)) {
      const id = folderKey(key, folder);
      const name = basenameOf(folder.path || folder.repoRoot || "") || folder.name;
      const label = folder.sharedId && folder.machineId
        ? store.machineDisplayName(folder.machineId, "relay") + " · " + name : name;
      map.set(id, {entry, folders: [folder], key: id, id, label, sessions: [], sessionCount:0, remaining: 0, pages: 1});
    }
  }
  const times = new Map<SessionSummary, number>();
  const hiddenByWindow=new Set<string>();
  let naming=false;
  for (const s of store.filteredSessions()) {
    const folder = registeredFolder(s, projects);
    if (!folder) continue;
    const root = projectKey(projectRoot(folder, projects));
    if (hidden.has(root)) continue;
    const group=map.get(split(folder) ? folderKey(root,folder) : root);
    if (group) group.sessionCount++;
    const view = chatView(store, s.machineId);
    const span = machineSessionWindowSpan(view.window);
    const created = Date.parse(s.startedAt ?? "") || 0;
    const activity = activityTime(store,s);
    const pin = pins.has(pinKey(s));
    if (!pin && s.sessionId !== selected) {
      if (s.titlePending) { naming=true; continue; }
      if (span!==undefined && activity<now-span) { hiddenByWindow.add(s.machineId); continue; }
    }
    times.set(s, view.sort === "created" ? created : activity);
    if (pin) {
      pinned.push(s);
      continue;
    }
    group?.sessions.push(s);
  }
  const compare = (a: SessionSummary, b: SessionSummary) => times.get(b)! - times.get(a)!;
  for (const group of map.values()) {
    group.sessions.sort(compare);
    group.pages = batches[group.key] ?? 1;
    // Keep each page a prefix of the global order. Start the next page as
    // soon as adding another row would exceed that machine's batch size.
    const counts = new Map<string, number>();
    let page = 1;
    const pages = group.sessions.map(s => {
      if ((counts.get(s.machineId) ?? 0) >= chatView(store, s.machineId).pageSize) {
        page++;
        counts.clear();
      }
      counts.set(s.machineId, (counts.get(s.machineId) ?? 0) + 1);
      if (s.sessionId === selected) group.pages = Math.max(group.pages, page);
      return page;
    });
    const visible = group.sessions.filter((_, i) => pages[i] <= group.pages);
    group.remaining = group.sessions.length - visible.length;
    if (group.remaining) group.nextChat=pinKey(group.sessions[visible.length]);
    group.sessions = visible;
  }
  const rank = (g: ProjectGroup) => Number(store.settings().pinnedProjects.includes(g.entry.key));
  return {pinned: pinned.sort(compare), groups: [...map.values()].sort((a,b) => rank(b) - rank(a)),
    naming:!times.size && naming, hiddenByWindow:times.size || naming?[]:[...hiddenByWindow]};
}

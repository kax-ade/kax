import { signal } from "nsh";
import type { WorkspaceMemberInfo, RedeemableRole } from "../../packages/protocol/src/relay";
import type { RelayFleetClient } from "kax-native";
import { pathKey, writable, type SharedWorkspace } from "./projects";
import type { ProjectInfo, RemoteMachineInfo } from "./types";

type Project = SharedWorkspace["projects"][number];
type Registration = { machineId: string; finish: (p?: ProjectInfo, error?: string) => void };

type Client = Pick<RelayFleetClient, "orgTree" | "createOrgProject" | "registerFolder" | "createCheckout" | "refreshSessions" |
  "relayUserId" | "workspaceMembers" | "projectMembers" | "renameOrgProject" | "deleteOrgProject" |
  "setProjectRole" | "transferProjectOwnership">;

export function sharedProjectStore(client: Client, machines: () => RemoteMachineInfo[]) {
  const workspaces = signal<SharedWorkspace[]>([]);
  const selected = signal("");
  const error = signal("");
  const requests = new Map<string, Registration>();
  let generation = 0;
  let request = 0;
  let revision = 0;

  function clear() {
    generation++;
    for (const job of requests.values()) job.finish(undefined, "Relay disconnected.");
    workspaces.set([]);
    selected.set("");
    error.set("");
  }

  async function refresh() {
    const rev = ++revision;
    const epoch = generation;
    try {
      const tree = JSON.parse(await client.orgTree());
      if (rev !== revision || epoch !== generation) return;
      if (!Array.isArray(tree.workspaces)) throw new Error("Invalid workspace list.");
      workspaces.set(tree.workspaces);
      if (selected() && !workspaces().some(w => w.workspaceId === selected())) selected.set("");
      error.set("");
    } catch (err) {
      if (epoch === generation && rev === revision) error.set(String(err));
    }
  }

  function edit(id: string, projectId: string) {
    const epoch = generation;
    function current() {
      const w = workspaces().find(w => w.workspaceId === id);
      const project = w?.projects.find(p => p.projectId === projectId);
      if (!w || !project || generation !== epoch || selected() !== id) throw new Error("This project is no longer available.");
      return { w, project };
    }
    const roster = signal<{directory:WorkspaceMemberInfo[]; members:WorkspaceMemberInfo[]} | null>(null);
    const failure = signal("");
    let version = 0;
    async function load() {
      const ticket = ++version;
      roster.set(null);
      failure.set("");
      try {
        current();
        const [directory, members] = await Promise.all([client.workspaceMembers(id),client.projectMembers(projectId)]);
        current();
        if (ticket === version) roster.set({directory:JSON.parse(directory),members:JSON.parse(members)});
      } catch (err) {
        if (ticket === version) failure.set(String(err));
      }
    }
    const access = () => {
      const members = roster()?.members ?? [];
      const directory = roster()?.directory ?? [];
      const explicit = members.filter(m => m.role === "owner");
      const owners = explicit.length ? explicit : directory.filter(m => m.role === "owner");
      const candidates = directory.filter(m => !owners.some(o => o.userId === m.userId));
      const role = workspaces().find(w => w.workspaceId === id)?.role;
      const own = members.find(m => m.userId === client.relayUserId)?.role;
      const manage = (r?: string) => r === "admin" || r === "owner";
      return {
        owners, candidates, directory, members,
        canManage: !!roster() && (manage(role) || manage(own)),
        canTransfer: owners.some(o => o.userId === client.relayUserId),
        canWrite: !!roster() && ["member","admin","owner"].includes(own ?? role ?? ""),
      };
    };
    function requireManager() {
      current();
      if (!access().canManage) throw new Error("You cannot manage this project.");
    }
    async function rename(name: string) {
      requireManager();
      const result = JSON.parse(await client.renameOrgProject(projectId,name));
      const { w, project } = current();
      if (result.projectId !== projectId || result.workspaceId !== id || !result.name) throw new Error("Invalid project response.");
      upsert(w,{...project,name:result.name});
    }
    async function remove() {
      requireManager();
      await client.deleteOrgProject(projectId);
      if (generation !== epoch) return;
      revision++;
      workspaces.update(rows => rows.map(w => w.workspaceId !== id ? w :
        {...w,projects:w.projects.filter(p => p.projectId !== projectId)}));
    }
    async function setRole(target: string, next?: RedeemableRole) {
      requireManager();
      const {members,directory} = access();
      const inherited = directory.find(m => m.userId === target);
      const member = members.find(m => m.userId === target) ?? inherited;
      if (!member || member.role === "owner" || (!inherited && next)) throw new Error("This role cannot be changed.");
      await client.setProjectRole(projectId,target,next ?? null);
      await load();
    }
    async function transfer(target: string) {
      current();
      if (!access().canTransfer || !access().candidates.some(m => m.userId === target)) throw new Error("Choose a new owner.");
      await client.transferProjectOwnership(projectId,target);
      await load();
    }
    return {roster, failure, load, access, rename, remove, setRole, transfer};
  }

  function requireWorkspace(id: string, epoch: number) {
    const found = workspaces().find(w => w.workspaceId === id);
    if (!found || generation !== epoch || !writable(found)) throw new Error("This workspace is no longer writable.");
    return found;
  }

  function upsert(workspace: SharedWorkspace, project: Project) {
    revision++;
    workspaces.update(rows => rows.map(w => w.workspaceId !== workspace.workspaceId ? w : {
      ...w, projects:[...w.projects.filter(p => p.projectId !== project.projectId), project],
    }));
  }

  async function create(id: string, name: string) {
    const epoch = generation;
    requireWorkspace(id, epoch);
    const project = JSON.parse(await client.createOrgProject(id, name));
    if (!project.projectId || project.workspaceId !== id) throw new Error("Invalid project response.");
    upsert(requireWorkspace(id, epoch), {...project, checkouts:[]});
    return project.projectId as string;
  }

  function register(machineId: string, path: string) {
    return new Promise<ProjectInfo>((resolve,reject) => {
      const id = "checkout-" + Date.now() + "-" + ++request;
      const timer = setTimeout(() => requests.get(id)?.finish(undefined,"Folder registration timed out."),30000);
      requests.set(id, {machineId,finish(p,reason) {
        requests.delete(id);
        clearTimeout(timer);
        if (p?.projectId && p.path) resolve(p);
        else reject(new Error(reason || "Could not register folder."));
      }});
      try { client.registerFolder(machineId,path,id); }
      catch (err) { requests.get(id)?.finish(undefined,String(err)); }
    });
  }

  function settle(msg: Record<string,unknown>) {
    const job = requests.get(String(msg.requestId));
    if (!job || msg.sourceMachineId !== job.machineId) return;
    const p = msg.project as ProjectInfo | undefined;
    const event = msg.event as {kind?:string; data?:{message?:string}} | undefined;
    if (msg.type === "project.lifecycle" && msg.change === "added" && p?.machineId === job.machineId) job.finish(p);
    if (msg.type === "session.event" && event?.kind === "error") job.finish(undefined,event.data?.message);
  }

  async function add(id: string, projectId: string, machineId: string, path: string) {
    const epoch = generation;
    const get = () => {
      const w = requireWorkspace(id,epoch);
      const project = w.projects.find(p => p.projectId === projectId);
      if (!project) throw new Error("This project no longer exists.");
      return {w,project};
    };
    if (!machines().some(m => m.machineId === machineId && m.online)) throw new Error("Machine is offline.");
    const existing = get().w.projects.find(p => p.checkouts.some(c => c.machineId === machineId && pathKey(c.path) === pathKey(path)));
    if (existing && existing.projectId !== projectId) throw new Error("This folder belongs to " + existing.name + ".");
    if (existing) return;
    const registered = await register(machineId,path);
    const owner = get().w.projects.find(p => p.checkouts.some(c => c.machineId === machineId &&
      (c.daemonProjectId === registered.projectId || pathKey(c.path) === pathKey(registered.path!))));
    if (owner && owner.projectId !== projectId) throw new Error("This folder belongs to " + owner.name + ".");
    if (owner) return;
    const checkout = JSON.parse(await client.createCheckout(projectId,machineId,registered.path!,registered.projectId!));
    const current = get();
    if (!checkout.checkoutId || checkout.projectId !== projectId || checkout.machineId !== machineId) throw new Error("Invalid checkout response.");
    upsert(current.w,{...current.project,checkouts:[...current.project.checkouts.filter(c => c.checkoutId !== checkout.checkoutId),checkout]});
    try { client.refreshSessions(); }
    catch (err) { error.set("Checkout saved. Could not refresh chats: " + String(err)); }
  }
  return {workspaces,selected,error,clear,refresh,create,add,settle,edit};
}

import { batch, signal } from "nsh";
import type { WorkspaceMemberInfo, RedeemableRole, MachineAccess, MachinePermission } from "../../packages/protocol/src/relay";
import type { RelayFleetClient } from "kax-native";
import { addFolder } from "../../packages/client/src/components/addFolder";
import { machineAccessState } from "../../packages/client/src/components/machineAccessState";
import { RelayOrgError } from "../../packages/client/src/relay/orgError";
import { checkoutRegistration, pathKey, writable, type SharedWorkspace } from "./projects";
import type { ProjectInfo, RemoteMachineInfo } from "./types";
import { canManageWorkspace, discoveryLocked, resolveWorkspaceTrust } from "./workspaceTrust";

export type ConfirmMove = (holder:string) => Promise<boolean>;
type Project = SharedWorkspace["projects"][number];
type Registration = { machineId: string; finish: (p?: ProjectInfo, error?: string) => void };

// The fleet transport sends session.list to the entire connected pool. One
// request covers both sides of a move, even if the path is identical.
function checkoutLocations(rows:readonly SharedWorkspace[]) {
  return new Set(rows.flatMap(w=>w.projects.flatMap(p=>p.checkouts.map(c=>
    JSON.stringify([w.workspaceId,p.projectId,c.checkoutId,c.machineId,c.path,c.daemonProjectId])))));
}

type Client = Pick<RelayFleetClient, "orgTree" | "createOrgProject" | "registerFolder" | "createCheckout" | "refreshSessions" |
  "relayUserId" | "relayUrl" | "updateWorkspace" | "workspaceMembers" | "projectMembers" | "renameOrgProject" | "deleteOrgProject" |
  "setProjectRole" | "transferProjectOwnership" | "deleteCheckout" | "unregisterFolder" | "machineAccess">;

export function sharedProjectStore(client: Client, machines: () => RemoteMachineInfo[], registrations: () => ProjectInfo[] = () => [],
  onWorkspaceLost?:()=>void) {
  const permissions = signal<Record<string,MachinePermission> | null>(null);
  // The relay omits shared for non-owners. False is an owner's private machine.
  const sharing=signal(new Map<string,boolean>());
  const manageable=signal(new Set<string>());
  const accessError = signal("");
  const checkingAccess = signal(false);
  const machineAccess = (id:string) => {
    const rows=permissions();
    const permission=rows && Object.hasOwn(rows,id) ? rows[id] : undefined;
    return machineAccessState(permission,true,rows===null ? "pending" : accessError() ? "failed" : "loaded");
  };
  let accessRevision = 0;
  // Keep the last successful access snapshot for read-only outage views.
  // A legacy *row* lacks a scope; a missing row excludes a stale roster entry.
  const scopes=signal<Map<string,string|null|undefined>|undefined>(undefined);
  function inWorkspace(machine:string,workspaceId?:string) {
    if (!workspaceId) return true;
    const rows=scopes();
    if (rows) {
      if (!rows.has(machine)) return false;
      const scope=rows.get(machine);
      if (scope!==undefined) return scope===workspaceId;
    } else if (checkingAccess() || accessError()) return false;
    const assigned=machines().find(m=>m.machineId===machine)?.workspaceId;
    return !assigned || assigned===workspaceId;
  }
  const projectMachines=(workspaceId?:string)=>machines().filter(m=>m.online && inWorkspace(m.machineId,workspaceId));
  const writableMachine = (machine:string,workspaceId?:string) => projectMachines(workspaceId).some(m => m.machineId === machine)
    && machineAccess(machine) === "write";
  async function loadAccess() {
    const epoch = generation;
    const ticket = ++accessRevision;
    checkingAccess.set(true);
    try {
      const rows:MachineAccess[] = JSON.parse(await client.machineAccess());
      if (generation !== epoch || ticket !== accessRevision) return;
      const owned=new Map<string,boolean>();
      for (const row of rows) if (typeof row.shared==="boolean") owned.set(row.machineId,row.shared);
      batch(()=>{
        scopes.set(new Map(rows.map(row=>[row.machineId,row.projectWorkspaceId])));
        permissions.set(Object.fromEntries(rows.map(row => [row.machineId,row.permission])));
        sharing.set(owned);
        manageable.set(new Set(rows.filter(row=>row.manage===true).map(row=>row.machineId)));
        accessError.set("");
      });
    } catch (err) {
      if (generation !== epoch || ticket !== accessRevision) return;
      batch(()=>{
        permissions.set({});
        sharing.set(new Map());
        manageable.set(new Set());
        accessError.set(String(err));
      });
    } finally {
      if (generation === epoch && ticket === accessRevision) checkingAccess.set(false);
    }
  }
  const workspaces = signal<SharedWorkspace[]>([]);
  const selected = signal("");
  const error = signal("");
  const removedOnHost = new Set<string>();
  const requests = new Map<string, Registration>();
  let generation = 0;
  let request = 0;
  let revision = 0;
  let receivedTree=false;
  let retrySessions=false;

  const offline=signal(false);
  const connection=signal(0);
  function leaveWorkspace() {
    if (!selected()) return;
    batch(()=>{
      onWorkspaceLost?.();
      selected.set("");
    });
  }
  function clear(keepSnapshot=false) {
    generation++;
    offline.set(keepSnapshot);
    connection.set(generation);
    permissions.set(null);
    sharing.set(new Map());
    manageable.set(new Set());
    checkingAccess.set(false);
    removedOnHost.clear();
    accessError.set("");
    for (const job of requests.values()) job.finish(undefined, "Relay disconnected.");
    if (!keepSnapshot) {
      scopes.set(undefined);
      receivedTree=false;
      retrySessions=false;
      leaveWorkspace();
      workspaces.set([]);
    }
    error.set("");
  }

  async function refresh() {
    const rev = ++revision;
    const epoch = generation;
    try {
      const tree = JSON.parse(await client.orgTree());
      if (rev !== revision || epoch !== generation) return;
      if (!Array.isArray(tree.workspaces)) throw new Error("Invalid workspace list.");
      const url = client.relayUrl;
      const resolved = url ? await Promise.all(tree.workspaces.map((w:SharedWorkspace) => resolveWorkspaceTrust(url,w))) : tree.workspaces;
      if (rev !== revision || epoch !== generation) return;
      if (receivedTree) {
        const before=checkoutLocations(workspaces());
        const after=checkoutLocations(resolved);
        if (before.size!==after.size || [...after].some(key=>!before.has(key))) retrySessions=true;
      }
      receivedTree=true;
      batch(()=>{
        workspaces.set(resolved);
        offline.set(false);
        if (selected() && !workspaces().some(w => w.workspaceId === selected())) leaveWorkspace();
      });
      error.set("");
      if (retrySessions && rev===revision && epoch===generation) {
        client.refreshSessions();
        retrySessions=false;
      }
    } catch (err) {
      if (epoch === generation && rev === revision) error.set(String(err));
    }
  }

  function workspaceEditor(id: string) {
    const epoch = generation;
    const url = client.relayUrl;
    const user = client.relayUserId;
    function current() {
      const w = workspaces().find(w => w.workspaceId === id);
      if (offline() || !w || selected() !== id || epoch !== generation || !url || !user ||
          url !== client.relayUrl || user !== client.relayUserId || !canManageWorkspace(w)) {
        throw new Error("This workspace is no longer editable.");
      }
      return w;
    }
    async function update(patch: {name:string} | {visibility:"private"|"public"; description:string}) {
      const w = current();
      if ("visibility" in patch && w.trustUnknown) throw new Error("Workspace trust settings are unavailable.");
      if ("visibility" in patch && patch.visibility === "public" && discoveryLocked(w)) {
        throw new Error("This workspace cannot be made public.");
      }
      const result = JSON.parse(await client.updateWorkspace(id, "name" in patch ? patch.name.trim() : null,
        "visibility" in patch ? patch.visibility : null, "description" in patch ? patch.description.trim() || null : null,
        url!, user!));
      current();
      if (result.workspaceId !== id || !result.name) throw new Error("Invalid workspace response.");
      revision++;
      workspaces.update(rows => rows.map(row => row.workspaceId !== id ? row : "name" in patch
        ? {...row,name:result.name} : {...row,visibility:result.visibility,description:result.description ?? undefined}));
    }
    return {update};
  }

  function edit(id: string, projectId: string) {
    const epoch = generation;
    function current() {
      const w = workspaces().find(w => w.workspaceId === id);
      const project = w?.projects.find(p => p.projectId === projectId);
      if (offline() || !w || !project || generation !== epoch || selected() !== id) throw new Error("This project is no longer available.");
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
        const [directory, members] = await Promise.all([client.workspaceMembers(id),client.projectMembers(projectId),loadAccess()]);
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
    async function detach(checkoutId:string, unregister:boolean,expectedId?:string) {
      const checkout = current().project.checkouts.find(c => c.checkoutId === checkoutId);
      if (!checkout || !access().canWrite || !writableMachine(checkout.machineId,id)) throw new Error("This folder is no longer writable.");
      if (unregister && !removedOnHost.has(checkoutId)) {
        const registration=()=>checkout.daemonProjectId ||
          checkoutRegistration(registrations(),checkout.machineId,checkout.path)?.projectId;
        const daemonId=registration();
        if (!daemonId) throw new Error("This folder is not registered on the machine.");
        if (expectedId!==undefined && expectedId!==daemonId) throw new Error("This folder moved. Check the project and try again.");
        // Check the relay's current owner before a destructive daemon write. A move
        // keeps the registration but replaces the checkout id.
        const tree: {workspaces:SharedWorkspace[]} = JSON.parse(await client.orgTree());
        const live = tree.workspaces.find(w => w.workspaceId === id)?.projects
          .find(p => p.projectId === projectId)?.checkouts.find(c => c.checkoutId === checkoutId);
        current();
        if (!live || (live.daemonProjectId || null) !== (checkout.daemonProjectId || null) || live.machineId !== checkout.machineId ||
            pathKey(live.path)!==pathKey(checkout.path) || registration()!==daemonId) {
          await refresh();
          throw new Error("This folder moved or was removed. Check the project and try again.");
        }
        // A path is unique within a workspace, not across workspaces. Don't
        // infer permission to unregister a binding another checkout uses.
        if (!live.daemonProjectId && tree.workspaces.some(w=>w.projects.some(p=>p.checkouts.some(other=>
          other.checkoutId!==checkoutId && other.machineId===live.machineId &&
          (other.daemonProjectId===daemonId || pathKey(other.path)===pathKey(live.path)))))) {
          throw new Error("This folder is used by another checkout. Take it out of this project instead.");
        }
        if (!access().canWrite || !writableMachine(checkout.machineId,id)) throw new Error("This folder is no longer writable.");
        await client.unregisterFolder(checkout.machineId,daemonId);
        if (epoch === generation) removedOnHost.add(checkoutId);
      }
      try {
        current();
        await retract(id,checkoutId,epoch);
        removedOnHost.delete(checkoutId);
      } catch (err) {
        if (unregister) throw new Error("Removed from the machine, but could not remove the checkout: " + String(err), {cause:err});
        throw err;
      }
    }
    return {roster, failure, load, access, rename, remove, setRole, transfer, detach};
  }

  function requireWorkspace(id: string, epoch: number) {
    const found = workspaces().find(w => w.workspaceId === id);
    if (offline() || !found || generation !== epoch || !writable(found)) throw new Error("This workspace is no longer writable.");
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

  async function retract(id:string, checkoutId:string, epoch:number) {
    if (generation !== epoch) throw new Error("Relay disconnected.");
    await client.deleteCheckout(checkoutId);
    if (epoch !== generation) return;
    revision++;
    workspaces.update(rows => rows.map(w => w.workspaceId !== id ? w : {...w,projects:w.projects.map(p =>
      ({...p,checkouts:p.checkouts.filter(c => c.checkoutId !== checkoutId)}))}));
  }

  async function add(id: string, projectId: string, machineId: string, path: string, confirm?: ConfirmMove) {
    const epoch = generation;
    const get = () => {
      const w = requireWorkspace(id,epoch);
      const project = w.projects.find(p => p.projectId === projectId);
      if (!project) throw new Error("This project no longer exists.");
      if (!inWorkspace(machineId,id)) throw new Error("The selected machine is outside this workspace.");
      if (!writableMachine(machineId,id)) throw new Error("Machine is offline or read-only.");
      return {w,project};
    };
    const {w,project} = get();
    const result = await addFolder({machineId,path,orgProject:project}, {
      workspaceId:id,org:{workspaces:[{createdAt:"",...w}]},
      projects:registrations().filter(p => p.machineId === machineId && p.path && p.projectId) as
        Parameters<typeof addFolder>[1]["projects"],
    }, {
      async addDaemonProject(machine,path) {
        get();
        const p = await register(machine,path);
        get();
        return {projectId:p.projectId!,path:p.path!};
      },
      async deleteCheckout(checkoutId) {
        get();
        await retract(id,checkoutId,epoch);
      },
      async createCheckout(target,body) {
        get();
        const checkout = JSON.parse(await client.createCheckout(target,machineId,body.path,body.daemonProjectId!));
        if (checkout.conflict) throw new RelayOrgError("Create checkout",409,checkout.conflict);
        const current = get();
        if (!checkout.checkoutId || checkout.projectId !== projectId || checkout.machineId !== machineId) throw new Error("Invalid checkout response.");
        upsert(current.w,{...current.project,checkouts:[...current.project.checkouts.filter(c => c.checkoutId !== checkout.checkoutId),checkout]});
        return checkout;
      },
    },async claim => {
      if (!confirm) throw new Error("This folder already belongs to another project.");
      const name = claim.kind === "relay" ? claim.projectName : claim.kind === "org" ? claim.project.name : undefined;
      return confirm(name ?? "");
    });
    if (result.kind === "cancelled") return false;
    if (result.kind === "already") return true;
    if (!get().project.checkouts.some(c => c.checkoutId === result.checkoutId)) await refresh();
    if (generation !== epoch) throw new Error("Relay disconnected after registration. Refresh to check the saved checkout.");
    try { client.refreshSessions(); }
    catch (err) { error.set("Checkout saved. Could not refresh chats: " + String(err)); }
    return result.path;
  }
  return {workspaces,selected,offline,connection,error,clear,refresh,create,add,register,settle,edit,workspaceEditor,inWorkspace,projectMachines,writableMachine,loadAccess,permissions,accessError,
    machineAccess,checkingAccess,sharing,manageable};
}

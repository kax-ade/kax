// The monitor also runs in the native shell without a DOM or a bundled
// plugin checkout. Only these fields of a Sync reply enter its state.
interface PluginIdentity {
  machineId: string; sessionId?: string; workspacePath?: string; contextId?: string;
  pluginId: string; contributionId: string; instanceId?: string;
}
interface State {
  projectId: string; operation?: string | null; action?: string; accountId?: string;
  server: string; title: string; phase: string; serverJob?: string; serverStatus?: string | null;
  error?: string; recoveryRequired?: boolean; localApplyStatus?: string | null;
  localSyncResult?: { operationId: string; action: string; changes: { added: string[]; modified: string[]; deleted: string[] } } | null;
}
interface Reply {
  state?: State; path?: string; server?: string; accountId?: string; id?: string; connected?: boolean; active?: boolean;
}

export type SyncNotice = { key: string; identity: PluginIdentity; project: string; flow?: "upload" | "download"; operation?: string; accountId?: string; server?: string; title: string; message: string; messageValues?: number[]; expiresAt?: number };
let notices: SyncNotice[] = [];
const listeners = new Set<() => void>();
const focusedProjects = new Map<string, string>();
let nextFlowRequest = 0;
const selectedFlows = new Map<string, { flow: "upload" | "download"; request: number; environment?: string; resultOperation?: string; project: string; previousProject?: string; previousFocused?: string }>();
export function clearSyncFocus(identity: PluginIdentity, request: number) {
  const scope = syncScope(identity);
  if (selectedFlows.get(scope)?.request !== request) return;
  const selection = selectedFlows.get(scope)!;
  selectedFlows.delete(scope);
  if (selection.previousProject === undefined) selectedProjects.delete(scope); else selectedProjects.set(scope, selection.previousProject);
  if (focusedProjects.get(scope) === selection.project) {
    if (selection.previousFocused === undefined) focusedProjects.delete(scope); else focusedProjects.set(scope, selection.previousFocused);
  }
}
export function ackSyncFocus(identity: PluginIdentity, request: unknown) {
  const scope = syncScope(identity);
  if (request === selectedFlows.get(scope)?.request) selectedFlows.delete(scope);
}
/** Keep the folder the user picked when project registration resolves to a repository root. */
export function syncFolderProject(root: string, folder: string) {
  const base = root.replace(/\\/g, "/").replace(/\/$/, ""), path = folder.replace(/\\/g, "/").replace(/\/$/, "");
  if (path === base) return ".";
  if (!path.startsWith(`${base}/`)) throw new Error("所选目录与注册目录不一致，请重新选择。");
  return path.slice(base.length + 1);
}
const selectedProjects = new Map<string, string>();
const selectedEnvironments = new Map<string, string>();
export function focusSyncEnvironment(identity: PluginIdentity, environment?: string) {
  if (environment) selectedEnvironments.set(syncScope(identity), environment);
}
export const syncEnvironment = (identity: PluginIdentity) => selectedFlows.get(syncScope(identity))?.environment ?? selectedEnvironments.get(syncScope(identity));
export const syncScope = (identity: PluginIdentity) => JSON.stringify([identity.contextId, identity.machineId, identity.workspacePath, identity.sessionId, identity.pluginId]);
export const getSyncNotices = () => notices;
export const subscribeSyncNotices = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const changed = () => listeners.forEach(listener => listener());
export function dismissSyncNotice(key: string) { notices = notices.filter(n => n.key !== key); changed(); }
export function focusSyncProject(identity: PluginIdentity, project: string, flow: "upload" | "download" = "upload", resultOperation?: string) {
  const request = ++nextFlowRequest;
  selectedFlows.set(syncScope(identity), { flow, request, environment: selectedEnvironments.get(syncScope(identity)), resultOperation, project, previousProject: selectedProjects.get(syncScope(identity)), previousFocused: focusedProjects.get(syncScope(identity)) });
  focusedProjects.set(syncScope(identity), project);
  selectedProjects.set(syncScope(identity), project);
  return request;
}

type Tracked = { identity: PluginIdentity; project: string; state: State; timer?: ReturnType<typeof setTimeout>; failures: number };
/** One host lifetime, independent of iframe mounts. All calls remain project-scoped. */
export class GearZeroSyncTasks {
  private tasks = new Map<string, Tracked>();
  private delivered = new Set<string>();
  private accounts = new Map<string, string | null>();
  private generations = new Map<string, number>();
  private disposed = false;
  constructor(private call: (identity: PluginIdentity, method: string, params: unknown) => Promise<unknown>,
    private available: (identity: PluginIdentity) => boolean) {}

  generation(identity: PluginIdentity, environment?: unknown) { return this.generations.get(JSON.stringify([identity.contextId, identity.machineId, environment])) ?? 0; }

  observe(identity: PluginIdentity, method: string, params: Record<string, unknown>, envelope: unknown, requestGeneration?: number): unknown {
    const response = envelope as { ok?: boolean; value?: Reply };
    if (!response?.ok || !response.value || this.disposed) return envelope;
    if (identity.pluginId === "kax.gear-zero-help" && identity.contributionId === "kax.gear-zero-help.editor" && response.value.state) {
      // Lobby replies name the authorized project; task.poll belongs to its delivery contribution.
      if (!response.value.path) return envelope;
      identity = { ...identity, contributionId: "kax.gear-zero-help.delivery", workspacePath: response.value.path, sessionId: undefined };
      params = { ...params, project: "." };
      if (method === "help.resume") method = "task.start";
    }
    const value = response.value, scope = syncScope(identity);
    const environment = params.environment ?? value.server ?? value.state?.server;
    const accountScope = JSON.stringify([identity.contextId, identity.machineId, environment]);
    if (method === "status" && requestGeneration !== undefined && requestGeneration !== this.generation(identity, environment))
      return { ...response, value: { ...value, selectedProject: selectedProjects.get(scope) } };
    const project = typeof params.project === "string" ? params.project : ".";
    const accountId = method === "auth.poll" ? value.id : value.accountId;
    const accountChanged = ["status", "auth.poll"].includes(method) && (typeof accountId === "string" || value.connected === false);
    if (method === "auth.logout" || (accountChanged && (method !== "status" || this.accounts.get(accountScope) !== (typeof accountId === "string" ? accountId : null)))) {
      const nextAccount = method === "auth.logout" || typeof accountId !== "string" ? null : accountId;
      if (method !== "status" || this.accounts.get(accountScope) !== nextAccount) this.generations.set(accountScope, this.generation(identity, environment) + 1);
      this.accounts.set(accountScope, nextAccount);
      const sameAccount = (target: PluginIdentity) => target.contextId === identity.contextId && target.machineId === identity.machineId;
      const obsolete = (owner: string | undefined) => method === "auth.logout" || owner !== accountId;
      for (const [key, task] of this.tasks) if (sameAccount(task.identity) && task.state.server === environment && obsolete(task.state.accountId)) { clearTimeout(task.timer); this.tasks.delete(key); }
      notices = notices.filter(n => !sameAccount(n.identity) || n.server !== environment || !obsolete(n.accountId)); changed();
      if (method === "auth.logout") return envelope;
    }
    if (method === "status") {
      const selection = selectedFlows.get(scope);
      return { ...response, value: { ...value, selectedProject: selectedProjects.get(scope), selectedFlow: selection?.flow, flowRequest: selection?.request, resultOperation: selection?.resultOperation, focusEnvironment: selection?.environment } };
    }
    const state = value.state;
    if (state?.accountId && this.accounts.has(accountScope) && this.accounts.get(accountScope) !== state.accountId) return envelope;
    if (state && ["project.inspect", "task.start"].includes(method)) {
      selectedProjects.set(scope, project);
      const selection = selectedFlows.get(scope); if (selection) selection.previousProject = project;
    }
    if (state?.operation && ["upload", "push", "pull", "download"].includes(state.action ?? "upload")) {
      const stoppedLocally = !value.active && (["binding", "snapshot", "downloading", "merging", "building", "capturing", "uploading", "applying"].includes(state.phase) || (!state.serverJob && !["idle", "ready"].includes(state.phase)) || (state.phase === "finalizing" && state.serverStatus === "uploading"));
      const key = JSON.stringify([identity.contextId, identity.machineId, identity.pluginId, state.projectId, state.server, state.accountId, state.operation]);
      if (method === "task.start") for (const outcome of this.delivered) if (outcome.startsWith(`${key}:`)) this.delivered.delete(outcome);
      let task = this.tasks.get(key);
      if (!task && (value.active || state.serverJob || method === "task.start" || stoppedLocally)) {
        task = { identity: { ...identity }, project, state, failures: 0 };
        this.tasks.set(key, task);
      }
      if (task) {
        if (method !== "background.poll") { task.identity = { ...identity }; task.project = project; }
        task.state = state;
        if (!value.active && (stoppedLocally || state.serverStatus === "ready" || ["ready", "interrupted", "cancelled", "conflicts"].includes(state.phase))) {
          const local = state.action === "pull" || state.action === "download";
          const localReady = local && state.phase === "ready" && !state.error && !state.recoveryRequired
            && (!state.localApplyStatus || state.localApplyStatus === "applied");
          const cloudReady = !local && (state.serverStatus === "ready" || state.phase === "ready");
          const needsLocal = state.localApplyStatus && state.localApplyStatus !== "applied";
          const result = state.localSyncResult && state.localSyncResult.operationId === state.operation && state.localSyncResult.action === state.action ? state.localSyncResult : undefined;
          const counts = result?.changes;
          const label = state.action === "download" ? "下载" : "拉取";
          const message = localReady ? !counts ? `${label}完成，历史变更明细未记录`
            : counts.added.length + counts.modified.length + counts.deleted.length === 0 ? `${label}完成，文件已一致，无需修改`
            : `${label}完成：新增 {0}、修改 {1}、删除 {2}`
            : cloudReady && state.action === "push" ? "源码已同步" : cloudReady ? needsLocal ? "私有版本已就绪，本地同步需要处理" : "私有试玩已就绪"
            : state.phase === "cancelled" ? "同步已取消" : "同步需要处理";
          const outcome = `${key}:${message}`;
          if (method !== "task.cancel" && !this.delivered.has(outcome)) {
            notices = [...notices.filter(n => n.key !== key), { key, identity: task.identity, project: task.project, flow: local ? "download" : "upload", operation: state.operation || undefined, accountId: state.accountId, server: state.server, title: state.title, message, ...(localReady && counts ? { messageValues: [counts.added.length, counts.modified.length, counts.deleted.length] } : {}), ...(localReady ? { expiresAt: Date.now() + 8000 } : {}) }];
            this.delivered.add(outcome); changed();
          }
          clearTimeout(task.timer); this.tasks.delete(key);
        } else if (!task.timer) this.schedule(key, task);
      }
    }
    const focusProject = focusedProjects.get(scope);
    if (method === "task.poll" && !value.active) focusedProjects.delete(scope);
    return method === "task.poll" ? { ...response, value: { ...value, focusProject } } : envelope;
  }

  private schedule(key: string, task: Tracked) {
    task.timer = setTimeout(async () => {
      task.timer = undefined;
      if (this.disposed || this.tasks.get(key) !== task) return;
      try {
        if (this.available(task.identity)) {
          const reply = await this.call(task.identity, "task.poll", { project: task.project, environment: task.state.server });
          if (this.disposed || this.tasks.get(key) !== task) return;
          const response = reply as { ok?: boolean; value?: Reply };
          if (!response?.ok) throw new Error("Unable to query sync task");
          const state = response.value?.state;
          if (!state) { this.tasks.delete(key); return; }
          if (state && (state.operation !== task.state.operation || state.server !== task.state.server || state.accountId !== task.state.accountId)) {
            this.tasks.delete(key); return;
          }
          task.failures = 0;
          this.observe(task.identity, "background.poll", { project: task.project, environment: task.state.server }, reply);
        }
      } catch { task.failures = Math.min(4, task.failures + 1); }
      if (!this.disposed && this.tasks.get(key) === task && !task.timer) this.schedule(key, task);
    }, [3000, 6000, 12000, 30000][Math.max(0, task.failures - 1)]);
  }

  dispose() {
    this.disposed = true;
    for (const task of this.tasks.values()) clearTimeout(task.timer);
    this.tasks.clear(); this.delivered.clear(); this.accounts.clear(); this.generations.clear();
    notices = []; selectedFlows.clear(); selectedEnvironments.clear(); selectedProjects.clear(); focusedProjects.clear(); changed();
  }
}

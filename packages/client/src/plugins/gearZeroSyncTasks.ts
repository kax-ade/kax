import type { Reply, State } from "@cadre/gear-zero-sync-plugin/contract";
import type { PluginIdentity } from "./pluginClient.js";

export type SyncNotice = { key: string; identity: PluginIdentity; project: string; environment: string; accountId?: string; title: string; message: string };
let notices: SyncNotice[] = [];
const listeners = new Set<() => void>();
const focusedProjects = new Map<string, { project: string; environment?: string }>();
const selectedProjects = new Map<string, string>();
export const syncScope = (identity: PluginIdentity) => JSON.stringify([identity.contextId, identity.machineId, identity.workspacePath, identity.sessionId]);
export const getSyncNotices = () => notices;
export const subscribeSyncNotices = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const changed = () => listeners.forEach(listener => listener());
export function dismissSyncNotice(key: string) { notices = notices.filter(n => n.key !== key); changed(); }
export function focusSyncProject(identity: PluginIdentity, project: string, environment?: string) {
  focusedProjects.set(syncScope(identity), { project, environment });
  selectedProjects.set(JSON.stringify([syncScope(identity), environment ?? ""]), project);
}

type Tracked = { identity: PluginIdentity; project: string; state: State; timer?: ReturnType<typeof setTimeout>; failures: number };
/** One host lifetime, independent of iframe mounts. All calls remain project-scoped. */
export class GearZeroSyncTasks {
  private tasks = new Map<string, Tracked>();
  private delivered = new Set<string>();
  private accounts = new Map<string, string | null>();
  private generations = new Map<string, number>();
  private disposed = false;
  private defaultEnvironments = new Map<string, string>();
  constructor(private call: (identity: PluginIdentity, method: string, params: unknown) => Promise<unknown>,
    private available: (identity: PluginIdentity) => boolean) {}

  environment(identity: PluginIdentity) { return focusedProjects.get(syncScope(identity))?.environment; }
  claimFocus(identity: PluginIdentity, params: Record<string, unknown>) {
    const scope = syncScope(identity), focus = focusedProjects.get(scope);
    // Consume a navigation attempt before I/O so a failed destination cannot pull the user back in a loop.
    if (focus && focus.environment === params.environment && focus.project === (params.project ?? ".")) focusedProjects.delete(scope);
  }
  private machineScope(identity: PluginIdentity) { return JSON.stringify([identity.contextId, identity.machineId]); }
  private accountScope(identity: PluginIdentity, environment?: string) { return JSON.stringify([this.machineScope(identity), environment ?? this.defaultEnvironments.get(this.machineScope(identity)) ?? ""]); }
  generation(identity: PluginIdentity, environment?: string) { return this.generations.get(this.accountScope(identity, environment)) ?? 0; }

  observe(identity: PluginIdentity, method: string, params: Record<string, unknown>, envelope: unknown, requestGeneration?: number): unknown {
    const response = envelope as { ok?: boolean; value?: Reply };
    if (!response?.ok || !response.value || this.disposed) return envelope;
    const value = response.value;
    if (params.environment && (value.server && value.server !== params.environment || value.state && value.state.server !== params.environment)) return envelope;
    const environment = String(params.environment ?? value.server ?? value.state?.server ?? this.defaultEnvironments.get(this.machineScope(identity)) ?? "");
    if (!params.environment && environment) this.defaultEnvironments.set(this.machineScope(identity), environment);
    const scope = JSON.stringify([syncScope(identity), environment]);
    const accountScope = this.accountScope(identity, environment);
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
      notices = notices.filter(n => !sameAccount(n.identity) || n.environment !== environment || !obsolete(n.accountId)); changed();
      if (method === "auth.logout") return envelope;
    }
    if (method === "status") return { ...response, value: { ...value, selectedProject: selectedProjects.get(scope) } };
    const state = value.state;
    if (state?.accountId && this.accounts.has(accountScope) && this.accounts.get(accountScope) !== state.accountId) return envelope;
    if (state && ["project.inspect", "task.start"].includes(method)) selectedProjects.set(scope, project);
    if (state?.operation && (state.action ?? "upload") === "upload") {
      const stoppedLocally = !value.active && (["binding", "snapshot", "downloading", "merging", "building", "capturing", "uploading", "applying"].includes(state.phase) || (!state.serverJob && !["idle", "ready"].includes(state.phase)) || (state.phase === "finalizing" && state.serverStatus === "uploading"));
      const key = JSON.stringify([identity.contextId, identity.machineId, state.projectId, state.server, state.accountId, state.operation]);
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
          const cloudReady = state.serverStatus === "ready" || state.phase === "ready";
          const needsLocal = state.localApplyStatus && state.localApplyStatus !== "applied";
          const message = cloudReady ? needsLocal ? "私有版本已就绪，本地同步需要处理" : "私有试玩已就绪"
            : state.phase === "cancelled" ? "同步已取消" : "同步需要处理";
          const outcome = `${key}:${message}`;
          if (method !== "task.cancel" && !this.delivered.has(outcome)) {
            notices = [...notices.filter(n => n.key !== key), { key, identity: task.identity, project: task.project, environment: state.server, accountId: state.accountId, title: state.title, message }];
            this.delivered.add(outcome); changed();
          }
          clearTimeout(task.timer); this.tasks.delete(key);
        } else if (!task.timer) this.schedule(key, task);
      }
    }
    const focus = focusedProjects.get(syncScope(identity));
    if (method === "task.poll" && !value.active && (!focus?.environment || focus.environment === environment)) focusedProjects.delete(syncScope(identity));
    return method === "task.poll" ? { ...response, value: { ...value, focusProject: focus?.project, focusEnvironment: focus?.environment } } : envelope;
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
    this.tasks.clear(); this.delivered.clear(); this.accounts.clear(); this.generations.clear(); this.defaultEnvironments.clear();
    notices = []; selectedProjects.clear(); focusedProjects.clear(); changed();
  }
}

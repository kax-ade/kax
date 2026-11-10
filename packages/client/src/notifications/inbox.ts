import type { SessionEventMsg } from "@cadre/protocol";
import type { StoreApi } from "zustand";
import type { SessionState } from "../store/store.js";
import type { ConfigStore } from "../store/configStore.js";
import { backgroundTasks, unsettled } from "../components/transcript/background-tasks.js";
import { sessionTitle } from "../components/session-list.js";
import { t } from "../i18n/index.js";
import type { NotificationKind, NotificationRequest, NotificationTarget } from "./notifier.js";

export interface InboxEntry extends NotificationTarget {
  id: string;
  kind: NotificationKind | "plan" | "task";
  title: string;
  body: string;
  at: number;
  read: boolean;
  /** Waiting on a person; reading one never answers it. */
  waiting: boolean;
  /** Derived from the latest session transcript, rather than a delivered activity notice. */
  request?: true;
}

const MAX_ENTRIES = 200;
const DOC = "notification-inbox";
const keyOf = (contextId: string, sessionId: string) => JSON.stringify([contextId, sessionId]);
const clip = (text: string) => [...text.replace(/\s+/g, " ").trim()].slice(0, 240).join("");
export const attentionCount = (entries: readonly InboxEntry[]) => entries.filter((entry) => entry.waiting || !entry.read).length;

/** One inbox per app store: remounting the rail cannot recreate the feed or its listeners. */
const inboxes = new WeakMap<StoreApi<SessionState>, NotificationInbox>();
export function notificationInbox(store: StoreApi<SessionState>): NotificationInbox {
  let inbox = inboxes.get(store);
  if (!inbox) { inbox = new NotificationInbox(store); inboxes.set(store, inbox); }
  return inbox;
}

export class NotificationInbox {
  private entries: InboxEntry[] = [];
  private listeners = new Set<() => void>();
  private config?: ConfigStore;
  private write: Promise<void> = Promise.resolve();
  private hydrated = false;
  private clearedBeforeLoad = new Set<string>();
  private witnessedSessions = new Set<string>();
  private snapshots = new Map<string, readonly SessionEventMsg[]>();
  constructor(private store: StoreApi<SessionState>) {}
  getSnapshot = (): readonly InboxEntry[] => this.entries;
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private publish(entries: InboxEntry[]): void {
    entries = entries.sort((a, b) => Number(b.waiting) - Number(a.waiting) || b.at - a.at).slice(0, MAX_ENTRIES);
    if (JSON.stringify(entries) === JSON.stringify(this.entries)) return;
    this.entries = entries;
    if (this.hydrated && this.config) {
      const body = JSON.stringify({ version: 1, entries: this.entries });
      this.write = this.write.then(() => this.config!.write(DOC, body)).catch((error: unknown) => {
        console.warn("[cadre] could not save notification inbox", error);
      });
    }
    for (const listener of this.listeners) listener();
  }
  async load(config: ConfigStore): Promise<void> {
    if (this.config) return;
    this.config = config;
    try {
      const raw = await config.read(DOC);
      if (raw) {
        const data = JSON.parse(raw) as { version?: unknown; entries?: unknown };
        if (data.version === 1 && Array.isArray(data.entries)) {
          const saved = data.entries.filter(validEntry).slice(0, MAX_ENTRIES);
          const live = new Map(this.entries.map((entry) => [entry.id, entry]));
          // A reconciliation during the read wins, while its read marker survives a restart.
          for (const entry of saved) {
            if (this.clearedBeforeLoad.has(entry.id)) continue;
            const current = live.get(entry.id);
            if (current) live.set(entry.id, { ...current, read: current.read || entry.read });
            else live.set(entry.id, entry);
          }
          this.entries = [...live.values()];
        }
      }
    } catch (error) { console.warn("[cadre] could not read notification inbox", error); }
    const loaded = this.entries;
    this.entries = [];
    this.hydrated = true;
    this.clearedBeforeLoad.clear();
    this.publish(loaded);
    // Reconcile again: saved requests may have been answered while this app was closed.
    this.snapshots.clear();
    this.reconcile();
    this.publish([...this.entries]);
  }
  markRead(ids: readonly string[]): void {
    const wanted = new Set(ids);
    if (!this.entries.some((entry) => wanted.has(entry.id) && !entry.read)) return;
    this.publish(this.entries.map((entry) => wanted.has(entry.id) ? { ...entry, read: true } : entry));
  }
  clearRead(ids: readonly string[] = this.entries.map((entry) => entry.id)): void {
    const visible = new Set(ids);
    const retained = this.entries.filter((entry) => !visible.has(entry.id) || entry.waiting || !entry.read || entry.request);
    if (!this.hydrated) {
      const kept = new Set(retained.map((entry) => entry.id));
      for (const entry of this.entries) if (!kept.has(entry.id)) this.clearedBeforeLoad.add(entry.id);
    }
    this.publish(retained);
  }
  activity(request: NotificationRequest, target: NotificationTarget): void {
    // Requests are reconciled from the transcript, even on silent initial replay.
    if (request.kind === "approval" || request.kind === "question") return;
    if (this.entries.some((entry) => entry.id === request.id)) return;
    this.publish([...this.entries, { ...request, ...target, at: Date.now(), read: false, waiting: false }]);
  }
  /** Reconcile only transcripts already delivered to this workspace; never attach extra sessions. */
  reconcile = (): void => {
    const state = this.store.getState();
    const contextId = state.active.contextId;
    // Roster observation does not require attaching a transcript. A saved request may belong to a
    // session this window has not reopened yet, and removing that session must still retire it.
    for (const [id, context] of state.contexts) {
      for (const sessionId of (id === contextId ? state.sessions : context.sessions).keys()) this.witnessedSessions.add(keyOf(id, sessionId));
    }
    if (!state.contexts.has(contextId)) {
      for (const sessionId of state.sessions.keys()) this.witnessedSessions.add(keyOf(contextId, sessionId));
    }
    let entries = this.entries.filter((entry) => {
      const key = keyOf(entry.contextId, entry.sessionId);
      const sessions = entry.contextId === contextId ? state.sessions : state.contexts.get(entry.contextId)?.sessions;
      // A session observed in this app and then removed from its roster is unavailable permanently
      // (or access was revoked). Startup/offline rows not yet observed stay as disabled history.
      if (entry.request && this.witnessedSessions.has(key) && sessions && !sessions.has(entry.sessionId)) {
        this.snapshots.delete(key);
        return false;
      }
      return true;
    });
    for (const [sessionId, events] of state.transcripts) {
      const key = keyOf(contextId, sessionId);
      if (this.snapshots.get(key) === events) continue;
      const summary = state.sessions.get(sessionId);
      if (!summary) continue;
      this.snapshots.set(key, events);
      this.witnessedSessions.add(key);
      if (summary.automated || summary.parentSessionId) continue;
      const session = sessionTitle(summary, state.transcripts);
      const previous = new Map(entries.map((entry) => [entry.id, entry]));
      const pending = requestsOf(events);
      const tasks = backgroundTasks(events, Date.now(), state.stallMinutes * 60_000).filter((task) => unsettled(task.status));
      const pendingIds = new Set(pending.map((item) => JSON.stringify([contextId, sessionId, item.kind, item.requestId])));
      const settledIds = new Set(events.flatMap((event) => {
        if (!["approval_resolved", "question_answered", "permission_withdrawn"].includes(event.event.kind)) return [];
        const id = (event.event.data as { requestId?: unknown } | undefined)?.requestId;
        const kinds = event.event.kind === "permission_withdrawn" ? ["approval", "question"] : [event.event.kind === "approval_resolved" ? "approval" : "question"];
        return typeof id === "string" ? kinds.map((kind) => JSON.stringify([contextId, sessionId, kind, id])) : [];
      }));
      // Loading may finish after a workspace switch, when its resolved transcript is no longer active.
      if (!this.hydrated) for (const id of settledIds) this.clearedBeforeLoad.add(id);
      entries = entries.filter((entry) => {
        if (!entry.request || entry.contextId !== contextId || entry.sessionId !== sessionId) return true;
        // A replay/tail can start after the ask. Absence is not an answer: retain a saved human
        // request until its explicit resolution/withdrawal arrives, or replace it with the same ask.
        if (entry.kind === "approval" || entry.kind === "question") return !pendingIds.has(entry.id) && !settledIds.has(entry.id);
        return false;
      });
      for (const item of pending) {
        const id = JSON.stringify([contextId, sessionId, item.kind, item.requestId]);
        const existing = previous.get(id);
        entries.push({ id, contextId, sessionId, kind: item.kind, title: t(item.kind === "question" ? "notifications.questionTitle" : item.kind === "plan" ? "notifications.planTitle" : "notifications.approvalTitle", { session }), body: clip(item.body), at: Date.parse(item.event.ts) || 0, read: existing?.read ?? false, waiting: item.kind !== "plan", request: true });
      }
      for (const task of tasks) {
        const id = JSON.stringify([contextId, sessionId, "task", task.key]);
        entries.push({ id, contextId, sessionId, kind: "task", title: t("notifications.taskTitle", { session }), body: clip(task.label), at: Date.parse(task.startedAt) || 0, read: previous.get(id)?.read ?? false, waiting: false, request: true });
      }
    }
    if (entries !== this.entries) this.publish(entries);
  };
}

function validEntry(value: unknown): value is InboxEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as InboxEntry;
  return typeof entry.id === "string" && entry.id.length < 1024 && typeof entry.contextId === "string" && typeof entry.sessionId === "string"
    && ["done", "error", "approval", "question", "mention", "stalled", "plan", "task"].includes(entry.kind)
    && typeof entry.title === "string" && entry.title.length <= 1000 && typeof entry.body === "string" && entry.body.length <= 1000
    && typeof entry.at === "number" && Number.isFinite(entry.at) && typeof entry.read === "boolean" && typeof entry.waiting === "boolean"
    && (entry.request === undefined || entry.request === true);
}

interface Pending { kind: "approval" | "question" | "plan"; requestId: string; body: string; event: SessionEventMsg }
/** Request ids, rather than event positions, make replay and overlapping requests idempotent. */
function requestsOf(events: readonly SessionEventMsg[]): Pending[] {
  const pending = new Map<string, Pending>();
  const settled = new Set<string>();
  let plan: Pending | undefined;
  for (const event of events) {
    const data = (event.event.data ?? {}) as Record<string, unknown>;
    const requestId = typeof data.requestId === "string" ? data.requestId : "";
    const kind = event.event.kind;
    if (kind === "approval_resolved" || kind === "permission_withdrawn") settled.add(`approval:${requestId}`);
    if (kind === "question_answered" || kind === "permission_withdrawn") settled.add(`question:${requestId}`);
    if (kind === "permission_request" && requestId) pending.set(`approval:${requestId}`, { kind: "approval", requestId, body: typeof data.tool === "string" ? data.tool : t("notifications.aTool"), event });
    if (kind === "agent_question" && requestId) {
      const first = Array.isArray(data.questions) ? data.questions[0] as { prompt?: unknown } | undefined : undefined;
      pending.set(`question:${requestId}`, { kind: "question", requestId, body: typeof first?.prompt === "string" ? first.prompt : t("notifications.questionBody"), event });
    }
    if (typeof data.subagentId === "string") continue;
    if (kind === "user_message" || kind === "binding_changed") plan = undefined;
    if (kind === "plan" && Array.isArray(data.entries)) {
      const unfinished = data.entries.filter((entry: unknown) => entry && typeof entry === "object" && (entry as { status?: unknown }).status !== "completed") as { content?: unknown }[];
      plan = unfinished.length ? { kind: "plan", requestId: String(event.seq), body: unfinished.map((entry) => typeof entry.content === "string" ? entry.content : "").filter(Boolean).join(" · "), event } : undefined;
    }
  }
  return [...pending.values()].filter((item) => !settled.has(`${item.kind}:${item.requestId}`)).concat(plan ? [plan] : []);
}

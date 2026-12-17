/**
 * Turn what happens in sessions into desktop notifications: a task finished, a permission waiting
 * for approval, a question from the agent, an @-mention from another person.
 *
 * It is a second listener on the engine rather than a branch in the controller, because it only
 * *reads*: it decides from the wire what deserves a notification and asks a {@link NotificationSink}
 * to post it. It never writes to the store. Whether the window is in front is the sink's question,
 * because only the host can answer it honestly (see `platform/notify.ts`).
 *
 * ## What counts as news
 *
 * The daemon replays a session's history on every `session.attach`, so "an event arrived" is not
 * "an event happened". An event is news only when it is **past what this client already knew** about
 * its session: past the roster's `lastSeq` the first time the session is seen, and past the highest
 * seq this notifier has seen for it after that. A replay is at or below that line by construction.
 * Each notification is also keyed (a request id, or a seq), so a duplicate delivery posts nothing.
 *
 * The roster's `lastSeq` is only as fresh as the last `session.lifecycle`, though, so a session first
 * attached long after it was listed replays events past it that are history. An event is therefore
 * also required to be **recent** ({@link FRESH_MS}). And a permission or a question is held for
 * {@link SETTLE_MS} before it is posted, so one already answered — in the same replay burst, or by
 * another window — never reaches the desktop.
 *
 * ## Mentions
 *
 * Two signals, because neither reaches every case. A `user_message` naming the reader carries who
 * wrote it and what they said, but it only arrives for a session this client receives events for.
 * `mention.state` reaches a client that is not looking at the session — that is its purpose — but
 * carries only a count. So a mention is posted from the message when there is one, and from the
 * count's rise when there is not, and whichever posts first silences the other for a few seconds.
 * The count is re-seeded on every (re)connect, so a seed is a baseline rather than news: see
 * {@link SEED_WINDOW_MS}. A first mention in a session this client is not receiving, landing inside
 * that window, is therefore missed — the cost of not re-announcing every outstanding mention on
 * every reconnect.
 *
 * ## Background tasks
 *
 * A plugin job - Asset Studio's image generation, an Unreal build, any plugin tool that answers
 * with a job (`components/transcript/background-tasks.ts`) - is posted when an answer about it says
 * it is done or failed, and once if it gets stuck (#1387): the plugin calls it `unresponsive`, or a
 * fresh answer said it was still going and nothing more is heard of it for the stalled-step
 * threshold. A job is heard of only through the agent's tool calls, so "done" fires when the
 * agent's check lands, not when the plugin finishes. A settled answer about a job this notifier
 * never saw running is posted only when its `finishedAt` is recent: an agent reading yesterday's
 * operation is not news. Settings › Notifications › *Notify about background tasks* turns these
 * off alone.
 *
 * Background **shells** and **subagents** are not posted on their own: when one ends, the vendor
 * hands the agent its notification and the agent takes a turn over it, whose end is the "done"
 * already posted above.
 */
import type {
  AgentQuestionData,
  SessionEventMsg,
  StateUpdateData,
  UserMessageData,
} from "@kax/protocol";
import type { notifications } from "../i18n/catalogs/en/notifications.js";
import type { NotificationMode } from "./mode.js";
import { stalledMinutes } from "../components/transcript/stallTiming.js";
import { PLUGIN_TOOL_PREFIX, mergeJob, pluginJobOf, pluginOfTool, unsettled, type PluginJob } from "../components/transcript/background-tasks.js";

/** What a notification is about. */
export type NotificationKind = "done" | "error" | "approval" | "question" | "mention" | "stalled";

/** One notification, as the notifier hands it to a sink. */
export interface NotificationRequest {
  /** Unique for the life of the page; what a click comes back with. */
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
}

/** Where a notification should take the reader. */
export interface NotificationTarget {
  contextId: string;
  sessionId: string;
}

/**
 * Something that can put a notification on the desktop. `onlyInBackground` asks it to stay quiet
 * when the app is the window in front.
 */
export interface NotificationSink {
  show(request: NotificationRequest, onlyInBackground: boolean, target?: NotificationTarget, source?: string): Promise<void>;
  /** Subscribe to clicks; the argument is the {@link NotificationRequest.id} that was clicked. */
  onActivated(handler: (id: string) => void): () => void;
  /** Ask for the right to post, where the target needs one asked for from a user gesture. */
  requestPermission?(): Promise<void>;
  /** Clear with zero. Hosts without an application badge can omit this. */
  setBadgeCount?(count: number): Promise<void>;
}

type EngineStatus = "connected" | "connecting" | "disconnected";
type SessionEvent = Pick<SessionEventMsg, "type" | "sessionId" | "ts" | "seq"> & {
  event: { kind: string; data?: unknown };
};
export type NotificationEvent = SessionEvent | { type: "mention.state"; sessionId: string; pending: Record<string, number> };
interface Summary { lastSeq: number; automated?: boolean | undefined; parentSessionId?: string | undefined }
interface State<S extends Summary> {
  active: { contextId: string };
  sessions: { get(id: string): S | undefined };
  stallMinutes: number;
  notificationMode: NotificationMode;
  notifyBackgroundTasks: boolean;
}

export interface NotificationOptions {
  sink: NotificationSink;
  /** Take the reader to the session a clicked notification is about. */
  navigate(target: NotificationTarget): void;
  /** Persistent activity feed; independent of the OS notification preference. */
  onNotification?(request: NotificationRequest, target: NotificationTarget): void;
  now?: () => number;
  /** For tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  /** For tests; the partner of {@link setTimer}. */
  clearTimer?: (handle: unknown) => void;
}

/**
 * How long after a connection comes up a `mention.state` is treated as the relay's seed rather than
 * as a new mention. The seed follows the hello within one round trip; a real mention in the same
 * window is still posted from its `user_message` when this client receives one.
 */
export const SEED_WINDOW_MS = 5_000;

/**
 * How old an event may be and still be news. Generous, because the stamp is the machine's clock and
 * the reader's may disagree with it; an event from a machine whose clock is behind by more than this
 * is not posted, which is the safe direction to be wrong in.
 */
export const FRESH_MS = 120_000;

/**
 * The least a stall notification waits after its watch is armed, even when the silence is already
 * long past the threshold. A replay arrives in more than one frame, so an old `running` edge must
 * give the `idle` behind it time to land before the turn is called stuck - and so must the events
 * a reconnect resumes.
 */
export const STALL_SETTLE_MS = 5_000;

/** How long a permission or a question waits for an answer that would make it moot. */
export const SETTLE_MS = 400;

/** How many clicked-through targets are remembered. A notification older than this is inert. */
const MAX_TARGETS = 200;
/** How many delivered keys are remembered for de-duplication. */
const MAX_KEYS = 2_000;

/** Longest snippet of agent text carried into a "done" notification's body. */
const SNIPPET_CHARS = 160;

export function createNotificationFeed<S extends Summary>(options: NotificationOptions & {
  store: {
    getState(): State<S>;
    subscribe(handler: (state: { stallMinutes: number }) => void): () => void;
  };
  engine: {
    status(): EngineStatus;
    onStatusChange?(handler: (status: EngineStatus) => void): () => void;
    onEvent(handler: (event: NotificationEvent) => void): () => void;
  };
  viewer(): string;
  title(summary: S): string;
  t(key: `notifications.${keyof typeof notifications}`, values?: Record<string, string | number>): string;
  eligible?(target: NotificationTarget): boolean;
  canShow?(onlyInBackground: boolean): boolean;
}): () => void {
  const { t } = options;
  const { store, engine, sink, navigate } = options;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  /**
   * The stalled-step watch (#1396): per session whose turn is `running`, the newest event of it and
   * one timer, re-armed on every event - a subagent's included, since that is progress too - and
   * dropped when the turn settles or waits on a person. So a session holds at most one timer, never
   * one per event. The entry outlives its timer, so a threshold changed in Settings can re-arm it.
   */
  const stallWatch = new Map<string, { handle: unknown; seq: number; from: number; contextId: string; sessionId: string; generation: number }>();
  /**
   * Stamped on each timer as it is armed and checked when it fires, so a timer that was cleared -
   * or one a host could not clear - is inert whatever the handle did.
   */
  let generation = 0;
  /** Sessions whose newest `state_update` of their own said `running` - narrower than {@link working}. */
  const running = new Set<string>();
  /** The highest seq the watch has taken per session, so a replay cannot rewrite what it knows. */
  const stallSeq = new Map<string, number>();
  /** Requests answered or withdrawn, so a held notification for one is dropped. */
  const settled = new Set<string>();

  let disposed = false;
  let counter = 0;
  const targets = new Map<string, NotificationTarget>();
  const delivered = new Set<string>();
  /** Highest seq seen per session, keyed by context too: two relays can share a session id space. */
  const highest = new Map<string, number>();
  /** The last thing the agent said per session, for the body of a "done". */
  const lastText = new Map<string, string>();
  /** Sessions whose last state was a turn in progress, so an `_exited` can tell a crash from a rest. */
  const working = new Set<string>();
  /** The reader's outstanding mention count per session, as of the last `mention.state`. */
  const mentionCounts = new Map<string, number>();
  /** When a mention was last posted per session, from either signal, so the other one stays quiet. */
  const mentionPostedAt = new Map<string, number>();
  /** Plugin tool calls by session and call id, so their answers can be read as jobs. */
  const pluginCalls = new Map<string, string>();
  /**
   * Plugin jobs outstanding as far as this notifier has seen - an answer said queued or running and
   * none since said it settled - with what that answer said, by session, plugin and job id.
   */
  const jobsSeenRunning = new Map<string, PluginJob>();
  /**
   * The "no news" watch over unsettled plugin jobs, by session and job id: one timer each, re-armed
   * by every fresh answer and dropped when one says the job settled.
   */
  const jobWatch = new Map<string, { handle: unknown; generation: number; heardAt: number; target: NotificationTarget; job: PluginJob }>();
  let connectedAt: number | undefined = engine.status() === "connected" ? now() : undefined;
  let lastStatus = engine.status();

  const keyOf = (contextId: string, sessionId: string) => `${contextId}\u0000${sessionId}`;

  function remember<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > max) map.delete(map.keys().next().value as K);
  }

  function rememberKey(key: string): boolean {
    if (delivered.has(key)) return false;
    delivered.add(key);
    if (delivered.size > MAX_KEYS) delivered.delete(delivered.values().next().value as string);
    return true;
  }

  function post(kind: NotificationKind, target: NotificationTarget, title: string, body: string, source?: string): void {
    if (disposed || options.eligible?.(target) === false) return;
    counter += 1;
    const id = `kax-n${now()}-${counter}`;
    // The OS click token belongs to this page; the inbox identity belongs to the source event.
    const activityId = source === undefined ? id : JSON.stringify([target.contextId, target.sessionId, kind, source]);
    options.onNotification?.({ id: activityId, kind, title, body }, target);
    const mode: NotificationMode = store.getState().notificationMode;
    if (mode === "off" || options.canShow?.(mode === "background") === false) return;
    remember(targets, id, target, MAX_TARGETS);
    sink.show({ id, kind, title, body }, mode === "background", target, source).catch((error: unknown) => {
      // Diagnosis, not a notice: the reader cannot act on a notification that failed to appear,
      // and a banner about it would be the very interruption they did not get.
      console.warn("[kax] could not show a notification", error);
    });
  }

  function postUnlessSettled(request: string, show: () => void): void {
    setTimer(() => {
      if (!settled.has(request)) show();
    }, SETTLE_MS);
  }

  /** Whether `event` is past what this client already knew about its session; records it if so. */
  function isNews(contextId: string, event: SessionEvent, summary: S | undefined): boolean {
    if (event.seq < 0) return false;
    const key = keyOf(contextId, event.sessionId);
    // The larger of the two: a roster refreshed after a reconnect can be ahead of what this notifier
    // saw, and the replay the re-attach brings is everything in between.
    const seen = Math.max(highest.get(key) ?? -1, summary?.lastSeq ?? -1);
    if (event.seq <= seen) return false;
    remember(highest, key, event.seq, MAX_KEYS);
    const at = Date.parse(event.ts);
    return Number.isNaN(at) || now() - at <= FRESH_MS;
  }

  /** Sessions nobody is waiting on: scripts' runs and an agent's own subagents. */
  function quiet(summary: S | undefined): boolean {
    return summary?.automated === true || summary?.parentSessionId !== undefined;
  }

  function titleOf(summary: S | undefined): string {
    if (summary === undefined) return t("notifications.untitled");
    return options.title(summary);
  }

  function onSessionEvent(event: SessionEvent): void {
    const state = store.getState();
    const contextId = state.active.contextId;
    const summary = state.sessions.get(event.sessionId);
    const kind = event.event.kind;
    const data = event.event.data as Record<string, unknown> | null | undefined;
    let wasWorking = false;

    watchForStall(contextId, event);
    // A subagent's own text and turn boundaries are tagged and are not the session's: its "done" is
    // not the parent's, and its words are not what the parent said last. Approval prompts are never
    // tagged (`SUBAGENT_ID_KEY` in `kax_protocol::lifecycle`) — whoever raised one, the session is
    // blocked on a person — so they still notify.
    if (typeof data?.subagentId === "string") return;
    // All kept even for a replay: a "done" after a reconnect should still quote the agent's last
    // words, an answer replayed beside its request must still settle it, and whether the agent was
    // working is what makes a later exit a crash.
    if (kind === "state_update") {
      const sessionKey = keyOf(contextId, event.sessionId);
      if ((data as Partial<StateUpdateData> | undefined)?.state === "idle") {
        wasWorking = working.delete(sessionKey);
      } else {
        wasWorking = false;
        working.add(sessionKey);
        if (working.size > MAX_KEYS) working.delete(working.values().next().value as string);
      }
    }
    if (kind === "assistant_text" && typeof data?.text === "string" && data.text.trim() !== "") {
      remember(lastText, keyOf(contextId, event.sessionId), data.text, MAX_KEYS);
    }
    // Kept even for a replay, like the bookkeeping above: a job seen running in the replay is one
    // whose later "done" is news.
    let job: PluginJob | undefined;
    const callId = typeof data?.toolCallId === "string" ? data.toolCallId : undefined;
    if (callId !== undefined && kind === "tool_call" && typeof data?.name === "string" && data.name.startsWith(PLUGIN_TOOL_PREFIX)) {
      remember(pluginCalls, `${keyOf(contextId, event.sessionId)}\u0000${callId}`, data.name, MAX_KEYS);
    }
    const toolName = callId === undefined ? undefined : pluginCalls.get(`${keyOf(contextId, event.sessionId)}\u0000${callId}`);
    let jobKey = "";
    if (toolName !== undefined && kind === "tool_result" && data?.isError !== true) {
      const answer = pluginJobOf(data?.output);
      if (answer !== undefined) {
        jobKey = `${keyOf(contextId, event.sessionId)}\u0000${pluginOfTool(toolName)}\u0000${answer.id}`;
        job = mergeJob(answer, jobsSeenRunning.get(jobKey));
      }
    }
    const jobWasRunning = job !== undefined && jobsSeenRunning.has(jobKey);
    if (job !== undefined && unsettled(job.status)) {
      remember(jobsSeenRunning, jobKey, job, MAX_KEYS);
      // Heard of, even in a replay: a check the agent made while this client was disconnected is
      // news about the job, and a watch timed from before it would call a healthy job stuck.
      const watched = jobWatch.get(jobKey);
      const at = Date.parse(event.ts);
      if (watched !== undefined && !Number.isNaN(at) && at > watched.heardAt) {
        watched.heardAt = at;
        watched.job = job;
        armJob(jobKey);
      }
    } else if (job !== undefined) {
      // Settled, even in a replay: a later answer about it is history, not a job finishing now.
      jobsSeenRunning.delete(jobKey);
      unwatchJob(jobKey);
    }
    if ((kind === "approval_resolved" || kind === "question_answered" || kind === "permission_withdrawn")
      && typeof data?.requestId === "string") {
      settled.add(`${contextId}:${event.sessionId}:${data.requestId}`);
      if (settled.size > MAX_KEYS) settled.delete(settled.values().next().value as string);
    }
    if (!isNews(contextId, event, summary)) return;
    if (quiet(summary)) return;
    const target = { contextId, sessionId: event.sessionId };
    const session = titleOf(summary);

    switch (kind) {
      case "state_update": {
        const update = data as Partial<StateUpdateData> | undefined;
        if (update?.state !== "idle") return;
        if (update.stopReason === "end_turn") {
          if (!rememberKey(`done:${contextId}:${event.sessionId}:${event.seq}`)) return;
          const said = lastText.get(keyOf(contextId, event.sessionId));
          post("done", target, t("notifications.doneTitle", { session }), said === undefined ? t("notifications.doneBody") : snippet(said), `event:${event.seq}:${event.ts}`);
        } else if (update.stopReason === "_error" || update.stopReason === "refusal" || update.stopReason === "max_tokens"
          // The process went away mid-turn. At rest it is a session closing, which nobody is owed.
          || (update.stopReason === "_exited" && wasWorking)) {
          if (!rememberKey(`error:${contextId}:${event.sessionId}:${event.seq}`)) return;
          post("error", target, t("notifications.errorTitle", { session }), t("notifications.errorBody"), `event:${event.seq}:${event.ts}`);
        }
        return;
      }
      case "permission_request": {
        const requestId = typeof data?.requestId === "string" ? data.requestId : String(event.seq);
        if (!rememberKey(`approval:${contextId}:${event.sessionId}:${requestId}`)) return;
        const tool = typeof data?.tool === "string" && data.tool !== "" ? data.tool : t("notifications.aTool");
        postUnlessSettled(`${contextId}:${event.sessionId}:${requestId}`, () =>
          post("approval", target, t("notifications.approvalTitle", { session }), t("notifications.approvalBody", { tool }), `request:${requestId}`));
        return;
      }
      case "agent_question": {
        const question = data as Partial<AgentQuestionData> | undefined;
        const requestId = typeof question?.requestId === "string" ? question.requestId : String(event.seq);
        if (!rememberKey(`question:${contextId}:${event.sessionId}:${requestId}`)) return;
        const prompt = question?.questions?.[0]?.prompt;
        postUnlessSettled(`${contextId}:${event.sessionId}:${requestId}`, () =>
          post("question", target, t("notifications.questionTitle", { session }), typeof prompt === "string" && prompt.trim() !== "" ? snippet(prompt) : t("notifications.questionBody"), `request:${requestId}`));
        return;
      }
      case "user_message": {
        const message = data as Partial<UserMessageData> | undefined;
        const viewer = options.viewer();
        if (message?.userId === undefined || message.userId === viewer) return;
        if (!message.mentions?.some((mention) => mention.userId === viewer)) return;
        if (!rememberKey(`mention:${contextId}:${event.sessionId}:${event.seq}`)) return;
        // The count can arrive first (it rides the relay; the message may ride a peer channel), and
        // then it has already been said.
        if (mentionedRecently(keyOf(contextId, event.sessionId))) return;
        remember(mentionPostedAt, keyOf(contextId, event.sessionId), now(), MAX_KEYS);
        post(
          "mention",
          target,
          t("notifications.mentionTitle", { name: message.name ?? t("notifications.someone"), session }),
          typeof message.text === "string" ? snippet(message.text) : "",
          `event:${event.seq}:${event.ts}`,
        );
        return;
      }
      case "tool_result": {
        if (job === undefined) return;
        if (unsettled(job.status)) watchJob(jobKey, target, job, event.ts);
        if (!state.notifyBackgroundTasks) return;
        postJob(jobKey, target, session, job, jobWasRunning);
        return;
      }
      default:
        return;
    }
  }

  function jobLabel(job: PluginJob): string {
    return job.label ?? job.jobKind ?? t("notifications.aTask");
  }

  /** Post what `job`'s newest answer says, if it is news. See "Background tasks" above. */
  function postJob(key: string, target: NotificationTarget, session: string, job: PluginJob, wasRunning: boolean): void {
    const label = jobLabel(job);
    if (job.status === "stuck") {
      // Only about a job this notifier saw going: an agent reading yesterday's run is not news.
      if (!wasRunning) return;
      if (!rememberKey(`taskStuck:${key}`)) return;
      post("stalled", target, t("notifications.taskStuckTitle", { session }), t("notifications.taskUnresponsiveBody", { task: label }), `job-stuck:${key}`);
      return;
    }
    if (unsettled(job.status) || job.status === "cancelled") return;
    if (!wasRunning) {
      const finished = job.finishedAt === undefined ? Number.NaN : Date.parse(job.finishedAt);
      if (Number.isNaN(finished) || now() - finished > FRESH_MS) return;
    }
    if (!rememberKey(`task:${key}`)) return;
    if (job.status === "done") post("done", target, t("notifications.taskDoneTitle", { session }), label, `job:${key}`);
    else post("error", target, t("notifications.taskFailedTitle", { session }), job.error === undefined ? label : `${label}: ${job.error}`, `job:${key}`);
  }

  function unwatchJob(key: string): void {
    const held = jobWatch.get(key);
    if (held !== undefined) clearTimer(held.handle);
    jobWatch.delete(key);
  }

  function watchJob(key: string, target: NotificationTarget, job: PluginJob, ts: string): void {
    const at = Date.parse(ts);
    unwatchJob(key);
    jobWatch.set(key, { handle: undefined, generation: ++generation, heardAt: Number.isNaN(at) ? now() : at, target, job });
    if (jobWatch.size > MAX_KEYS) unwatchJob(jobWatch.keys().next().value as string);
    armJob(key);
  }

  /**
   * (Re)start `key`'s "no news" timer against the threshold as it is set now. Not while disconnected:
   * silence then is the link's, not the job's, and reconnecting re-arms it.
   */
  function armJob(key: string): void {
    const entry = jobWatch.get(key);
    if (entry === undefined) return;
    clearTimer(entry.handle);
    entry.handle = undefined;
    entry.generation = ++generation;
    if (lastStatus !== "connected") return;
    const limit = store.getState().stallMinutes * 60_000;
    if (limit <= 0) return;
    const armed = entry.generation;
    entry.handle = setTimer(() => {
      const current = jobWatch.get(key);
      if (current?.generation !== armed) return;
      current.handle = undefined;
      const threshold = store.getState().stallMinutes * 60_000;
      if (threshold <= 0) return;
      if (now() - current.heardAt < threshold) {
        armJob(key);
        return;
      }
      const state = store.getState();
      if (!state.notifyBackgroundTasks || state.active.contextId !== current.target.contextId) return;
      const summary = state.sessions.get(current.target.sessionId);
      if (quiet(summary)) return;
      if (!rememberKey(`taskStuck:${key}`)) return;
      post("stalled", current.target, t("notifications.taskStuckTitle", { session: titleOf(summary) }),
        t("notifications.taskStuckBody", { task: jobLabel(current.job), minutes: stalledMinutes(now() - current.heardAt) }), `job-stuck:${key}`);
    }, Math.max(STALL_SETTLE_MS, entry.heardAt + limit - now()));
  }

  function unwatch(key: string): void {
    const held = stallWatch.get(key);
    if (held !== undefined) clearTimer(held.handle);
    stallWatch.delete(key);
  }

  /** Forget every watch, for good: the notifier is going away. */
  function unwatchAll(): void {
    for (const key of [...stallWatch.keys()]) unwatch(key);
    for (const key of [...jobWatch.keys()]) unwatchJob(key);
    running.clear();
    stallSeq.clear();
  }

  /**
   * Stop every timer and keep what they measure, while there is no connection to see a turn end on.
   *
   * Not forgotten, because the re-attach resumes *after* the last seq this client had: a turn that
   * was mid-call when the link dropped replays no `running` edge, and a watch cleared here could then
   * never be re-armed (found by an independent review of an earlier version that did clear it). On
   * reconnect each is re-armed, and the floor in {@link arm} gives the resumed events time to say
   * the turn finished before anything is posted.
   */
  function suspendAll(): void {
    for (const entry of [...stallWatch.values(), ...jobWatch.values()]) {
      clearTimer(entry.handle);
      entry.handle = undefined;
      entry.generation = ++generation;
    }
  }

  /** (Re)start `key`'s timer against the threshold as it is set *now*. */
  function arm(key: string): void {
    const entry = stallWatch.get(key);
    if (entry === undefined) return;
    clearTimer(entry.handle);
    entry.handle = undefined;
    entry.generation = ++generation;
    const limit = store.getState().stallMinutes * 60_000;
    if (limit <= 0) return;
    const seq = entry.seq;
    const armed = entry.generation;
    entry.handle = setTimer(() => {
      const current = stallWatch.get(key);
      if (current?.generation !== armed) return;
      current.handle = undefined;
      const threshold = store.getState().stallMinutes * 60_000;
      if (threshold <= 0) return;
      // Raised since this was armed, or a clock that ran early: wait out the rest.
      if (now() - current.from < threshold) {
        arm(key);
        return;
      }
      // A watch from a workspace the window has since left: its session map is not this one.
      if (store.getState().active.contextId !== current.contextId) return;
      const summary = store.getState().sessions.get(current.sessionId);
      if (quiet(summary)) return;
      if (!rememberKey(`stalled:${key}:${seq}`)) return;
      post(
        "stalled",
        { contextId: current.contextId, sessionId: current.sessionId },
        t("notifications.stalledTitle", { session: titleOf(summary) }),
        t("notifications.stalledBody", { minutes: stalledMinutes(now() - current.from) }),
        `stalled:${seq}:${current.from}`,
      );
    }, Math.max(STALL_SETTLE_MS, entry.from + limit - now()));
  }

  /**
   * Take `event` into the session's stall watch.
   *
   * Measured from the event's own `ts`, not from when it reached this client, so a session attached
   * long after it went quiet is called stuck at once rather than ten minutes later - that is the
   * reader returning to the forty-minute case, and it is exactly when they need telling. The
   * delivered key is the event's seq, so a replay of the same quiet spell never posts twice, and an
   * event at or below the newest one already taken is ignored outright: a replayed `idle` must not
   * cancel a live turn's watch, nor a replayed `running` revive a finished one.
   *
   * A subagent's event is progress, never lifecycle: its `idle` is the child finishing, not the
   * parent, so it re-arms a running parent's watch and changes nothing else.
   */
  function watchForStall(contextId: string, event: SessionEvent): void {
    if (event.seq < 0) return;
    const key = keyOf(contextId, event.sessionId);
    if (event.seq <= (stallSeq.get(key) ?? -1)) return;
    remember(stallSeq, key, event.seq, MAX_KEYS);
    const data = event.event.data as Record<string, unknown> | null | undefined;
    const child = typeof data?.subagentId === "string";
    if (event.event.kind === "state_update" && !child) {
      if (data?.state === "running") {
        running.add(key);
        if (running.size > MAX_KEYS) running.delete(running.values().next().value as string);
      } else running.delete(key);
    }
    if (!running.has(key)) {
      unwatch(key);
      return;
    }
    const at = Date.parse(event.ts);
    unwatch(key);
    stallWatch.set(key, { handle: undefined, seq: event.seq, from: Number.isNaN(at) ? now() : at, contextId, sessionId: event.sessionId, generation: ++generation });
    arm(key);
  }

  /** A threshold changed in Settings applies to the silences already being timed. */
  let lastStallMinutes = store.getState().stallMinutes;
  const unsubscribeStallSetting = store.subscribe((state) => {
    if (state.stallMinutes === lastStallMinutes) return;
    lastStallMinutes = state.stallMinutes;
    // Disconnected, the watches stay suspended: reconnecting re-arms them against the new value.
    if (lastStatus !== "connected") return;
    for (const key of stallWatch.keys()) arm(key);
    for (const key of jobWatch.keys()) armJob(key);
  });

  function mentionedRecently(key: string): boolean {
    const posted = mentionPostedAt.get(key);
    return posted !== undefined && now() - posted < SEED_WINDOW_MS;
  }

  /** Every connection change starts a new seed: what was counted on the last one is not a baseline. */
  function noteStatus(status: EngineStatus): void {
    if (status === lastStatus) return;
    lastStatus = status;
    connectedAt = status === "connected" ? now() : undefined;
    // A pending stall timer for a connection that dropped would post about a turn this client can no
    // longer see finish. See `suspendAll` for why the watches are kept and re-armed on reconnect.
    if (status === "connected") {
      for (const key of stallWatch.keys()) arm(key);
      for (const key of jobWatch.keys()) armJob(key);
    } else suspendAll();
    mentionCounts.clear();
  }

  function onMentionState(sessionId: string, pending: Record<string, number>): void {
    const state = store.getState();
    const contextId = state.active.contextId;
    const key = keyOf(contextId, sessionId);
    const count = pending[options.viewer()] ?? 0;
    const before = mentionCounts.get(key);
    remember(mentionCounts, key, count, MAX_KEYS);
    // The seed after a (re)connect is a baseline, whatever was held before it: counts from the last
    // connection were cleared when it dropped, and anything that rose meanwhile is not news now.
    const seeding = connectedAt === undefined || now() - connectedAt < SEED_WINDOW_MS;
    if (seeding || count <= (before ?? 0)) return;
    // Already said, with the sender and the words, from the message itself.
    if (mentionedRecently(key)) return;
    remember(mentionPostedAt, key, now(), MAX_KEYS);
    const summary = state.sessions.get(sessionId);
    if (quiet(summary)) return;
    const session = titleOf(summary);
    post("mention", { contextId, sessionId }, t("notifications.mentionTitle", { name: t("notifications.someone"), session }), t("notifications.mentionBody"));
  }

  const unsubscribeStatus = engine.onStatusChange?.(noteStatus) ?? (() => {});
  const unsubscribeEngine = engine.onEvent((event: NotificationEvent) => {
    // Also sampled here, for an engine with no status events.
    noteStatus(engine.status());
    if (event.type === "session.event") onSessionEvent(event);
    else if (event.type === "mention.state") onMentionState(event.sessionId, event.pending);
  });

  const unsubscribeClicks = sink.onActivated((id) => {
    const target = targets.get(id);
    if (target !== undefined && options.eligible?.(target) !== false) navigate(target);
  });

  return () => {
    disposed = true;
    unwatchAll();
    unsubscribeStallSetting();
    unsubscribeEngine();
    unsubscribeStatus();
    unsubscribeClicks();
  };
}

/** One line of at most {@link SNIPPET_CHARS} characters. */
function snippet(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  const chars = [...line];
  return chars.length <= SNIPPET_CHARS ? line : `${chars.slice(0, SNIPPET_CHARS - 1).join("")}…`;
}

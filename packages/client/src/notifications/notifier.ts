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
 */
import type {
  AgentQuestionData,
  DaemonEventMsg,
  SessionEventMsg,
  SessionSummary,
  StateUpdateData,
  UserMessageData,
} from "@cadre/protocol";
import type { StoreApi } from "zustand";
import type { Engine, EngineStatus } from "../engine/engine.js";
import type { SessionState } from "../store/store.js";
import { selectViewerUserId, type ContextId } from "../store/context.js";
import { sessionTitle } from "../components/session-list.js";
import { t } from "../i18n/index.js";
import type { NotificationMode } from "./mode.js";

/** What a notification is about. */
export type NotificationKind = "done" | "error" | "approval" | "question" | "mention";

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
  contextId: ContextId;
  sessionId: string;
}

/**
 * Something that can put a notification on the desktop. `onlyInBackground` asks it to stay quiet
 * when the app is the window in front.
 */
export interface NotificationSink {
  show(request: NotificationRequest, onlyInBackground: boolean): Promise<void>;
  /** Subscribe to clicks; the argument is the {@link NotificationRequest.id} that was clicked. */
  onActivated(handler: (id: string) => void): () => void;
  /** Ask for the right to post, where the target needs one asked for from a user gesture. */
  requestPermission?(): Promise<void>;
}

export interface NotifierOptions {
  store: StoreApi<SessionState>;
  engine: Pick<Engine, "onEvent" | "status" | "onStatusChange">;
  sink: NotificationSink;
  /** Take the reader to the session a clicked notification is about. */
  navigate(target: NotificationTarget): void;
  now?: () => number;
  /** For tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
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

/** How long a permission or a question waits for an answer that would make it moot. */
export const SETTLE_MS = 400;

/** How many clicked-through targets are remembered. A notification older than this is inert. */
const MAX_TARGETS = 200;
/** How many delivered keys are remembered for de-duplication. */
const MAX_KEYS = 2_000;

/** Longest snippet of agent text carried into a "done" notification's body. */
const SNIPPET_CHARS = 160;

export function createNotifier(options: NotifierOptions): () => void {
  const { store, engine, sink, navigate } = options;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  /** Requests answered or withdrawn, so a held notification for one is dropped. */
  const settled = new Set<string>();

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

  function post(kind: NotificationKind, target: NotificationTarget, title: string, body: string): void {
    const mode: NotificationMode = store.getState().notificationMode;
    if (mode === "off") return;
    counter += 1;
    const id = `cadre-n${counter}`;
    remember(targets, id, target, MAX_TARGETS);
    sink.show({ id, kind, title, body }, mode === "background").catch((error: unknown) => {
      // Diagnosis, not a notice: the reader cannot act on a notification that failed to appear,
      // and a banner about it would be the very interruption they did not get.
      console.warn("[cadre] could not show a notification", error);
    });
  }

  function postUnlessSettled(request: string, show: () => void): void {
    setTimer(() => {
      if (!settled.has(request)) show();
    }, SETTLE_MS);
  }

  /** Whether `event` is past what this client already knew about its session; records it if so. */
  function isNews(contextId: string, event: SessionEventMsg, summary: SessionSummary | undefined): boolean {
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
  function quiet(summary: SessionSummary | undefined): boolean {
    return summary?.automated === true || summary?.parentSessionId !== undefined;
  }

  function titleOf(summary: SessionSummary | undefined): string {
    if (summary === undefined) return t("notifications.untitled");
    return sessionTitle(summary, store.getState().transcripts);
  }

  function onSessionEvent(event: SessionEventMsg): void {
    const state = store.getState();
    const contextId = state.active.contextId;
    const summary = state.sessions.get(event.sessionId);
    const kind = event.event.kind;
    const data = event.event.data as Record<string, unknown> | null | undefined;
    let wasWorking = false;

    // A subagent's own text and turn boundaries are tagged and are not the session's: its "done" is
    // not the parent's, and its words are not what the parent said last. Approval prompts are never
    // tagged (`SUBAGENT_ID_KEY` in `cadre_protocol::lifecycle`) — whoever raised one, the session is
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
          post("done", target, t("notifications.doneTitle", { session }), said === undefined ? t("notifications.doneBody") : snippet(said));
        } else if (update.stopReason === "_error" || update.stopReason === "refusal" || update.stopReason === "max_tokens"
          // The process went away mid-turn. At rest it is a session closing, which nobody is owed.
          || (update.stopReason === "_exited" && wasWorking)) {
          if (!rememberKey(`error:${contextId}:${event.sessionId}:${event.seq}`)) return;
          post("error", target, t("notifications.errorTitle", { session }), t("notifications.errorBody"));
        }
        return;
      }
      case "permission_request": {
        const requestId = typeof data?.requestId === "string" ? data.requestId : String(event.seq);
        if (!rememberKey(`approval:${contextId}:${event.sessionId}:${requestId}`)) return;
        const tool = typeof data?.tool === "string" && data.tool !== "" ? data.tool : t("notifications.aTool");
        postUnlessSettled(`${contextId}:${event.sessionId}:${requestId}`, () =>
          post("approval", target, t("notifications.approvalTitle", { session }), t("notifications.approvalBody", { tool })));
        return;
      }
      case "agent_question": {
        const question = data as Partial<AgentQuestionData> | undefined;
        const requestId = typeof question?.requestId === "string" ? question.requestId : String(event.seq);
        if (!rememberKey(`question:${contextId}:${event.sessionId}:${requestId}`)) return;
        const prompt = question?.questions?.[0]?.prompt;
        postUnlessSettled(`${contextId}:${event.sessionId}:${requestId}`, () =>
          post("question", target, t("notifications.questionTitle", { session }), typeof prompt === "string" && prompt.trim() !== "" ? snippet(prompt) : t("notifications.questionBody")));
        return;
      }
      case "user_message": {
        const message = data as Partial<UserMessageData> | undefined;
        const viewer = selectViewerUserId(state);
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
        );
        return;
      }
      default:
        return;
    }
  }

  function mentionedRecently(key: string): boolean {
    const posted = mentionPostedAt.get(key);
    return posted !== undefined && now() - posted < SEED_WINDOW_MS;
  }

  /** Every connection change starts a new seed: what was counted on the last one is not a baseline. */
  function noteStatus(status: EngineStatus): void {
    if (status === lastStatus) return;
    lastStatus = status;
    connectedAt = status === "connected" ? now() : undefined;
    mentionCounts.clear();
  }

  function onMentionState(sessionId: string, pending: Record<string, number>): void {
    const state = store.getState();
    const contextId = state.active.contextId;
    const key = keyOf(contextId, sessionId);
    const count = pending[selectViewerUserId(state)] ?? 0;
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
  const unsubscribeEngine = engine.onEvent((event: DaemonEventMsg) => {
    // Also sampled here, for an engine with no status events.
    noteStatus(engine.status());
    if (event.type === "session.event") onSessionEvent(event);
    else if (event.type === "mention.state") onMentionState(event.sessionId, event.pending);
  });

  const unsubscribeClicks = sink.onActivated((id) => {
    const target = targets.get(id);
    if (target !== undefined) navigate(target);
  });

  return () => {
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

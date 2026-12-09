/**
 * What the agent is doing right now, read off the transcript the pane already holds.
 *
 * **Derived, not stored.** The obvious alternative is a store slot fed by the `state_update`
 * ingest, and `ptyIdle` in `store.ts` is exactly that — but for a reason this does not share.
 * `pty.activity` is an *ephemeral edge* with no home in the numbered stream, so a map is the only
 * place it can live and it has to be cleared by hand on disconnect. `state_update` is a numbered
 * event: it survives replay-on-attach, it arrives in order with the events it describes, and
 * `insertBySeq` hands back the *same array* when nothing changed. So a selector memoized on array
 * identity costs nothing and, unlike a slot, cannot go stale against the transcript it describes.
 *
 * The scan is bounded by the current turn — see {@link sessionActivity} — so its cost is the length
 * of one turn rather than of the session.
 */

import type { SessionEventMsg } from "@cadre/protocol";
import { isSubagentEvent } from "../../store/subagents.js";
import { isThinkingHeartbeat, thinkingPiece } from "./convert.js";
import { describeTool } from "./tool-kind.js";

/**
 * The verb the strip shows. A closed set on purpose: the component turns each into a translated
 * word, and a vendor tool name reaching the DOM as English is how untranslated model output gets
 * into the UI. An unrecognised tool degrades to {@link "running"} with the tool's name as the
 * target, which is the one place a raw name is shown — as data, truncated, never as prose.
 */
export type ActivityVerb =
  | "reading"
  | "editing"
  | "writing"
  | "running"
  | "searching"
  | "fetching"
  | "delegating"
  | "planning"
  | "thinking"
  | "working";

export type SessionActivity =
  | { kind: "idle" }
  /** Blocked on a person — an outstanding permission request is the only cause CADRE models. */
  | { kind: "requires_action"; since: string }
  | {
      kind: "running";
      /** When the turn started: the `ts` of the `state_update` that announced it. */
      since: string;
      verb: ActivityVerb;
      /** What the verb is acting on, already truncated. Untrusted model output — render as text. */
      target?: string;
      /** The in-flight call the verb came from, when it came from one. */
      toolCallId?: string;
      /**
       * The newest line of what the agent is thinking, when it is thinking and said something.
       *
       * Only ever set beside `verb: "thinking"` — a call in flight is what the agent is *doing*,
       * and a thought from before it began is stale by definition. Untrusted model output, already
       * whitespace-collapsed and capped: render as text, never as prose.
       */
      thought?: string;
      /**
       * The `ts` of the newest event of this turn, of any kind: the last moment anything moved.
       *
       * What the stall notice measures (#1396), and deliberately looser than "the step changed": a
       * streamed thought, a thinking heartbeat, a subagent's own work and a tool's partial output
       * are all progress, even though none of them changes the verb. Only silence counts as stuck.
       * The turn's edge when nothing has followed it yet.
       */
      progressAt: string;
      /**
       * The vendor's name for the call that settled last, when nothing has happened since it did.
       *
       * The `working` reading had nothing to say about *which* step a stuck turn was on, and the
       * case reported in #1396 is exactly that one: a Bash call that finished, a result that came
       * back, and then forty minutes of `Working…` while the CLI never took the next step. Raw
       * vendor data (`Bash`, `exec_command`), shown as data, never as prose.
       */
      after?: string;
    };

/** Longer than a filename and shorter than a line. Model output, so it needs a ceiling. */
const TARGET_LIMIT = 40;

/**
 * A sentence of reasoning, not a paragraph.
 *
 * Three times `TARGET_LIMIT` because this is the whole line rather than one noun in it, and capped
 * at all for the same two reasons: it reaches the DOM and an `aria-label`, and a model that emits a
 * kilobyte without a newline would otherwise hand the layout a single unbreakable word.
 */
const THOUGHT_LIMIT = 120;

/**
 * How a tool name reads in the strip, and where its target comes from.
 *
 * Keyed on the vendor's name verbatim, because that is what the wire carries and mapping it to a
 * CADRE taxonomy first would only add a second table to keep in step. `ToolCallData.kind` exists
 * and is deliberately *not* used: it is optional, no Claude path sets it, and a table keyed on
 * something usually absent would answer `working` for almost every call.
 */
const TOOLS: Record<string, { verb: ActivityVerb; target?: (input: Record<string, unknown>) => unknown }> = {
  Read: { verb: "reading", target: (i) => basename(i.file_path) },
  NotebookRead: { verb: "reading", target: (i) => basename(i.file_path) },
  read_file: { verb: "reading", target: (i) => basename(i.Path ?? i.path ?? i.file_path) },
  view_file: { verb: "reading", target: (i) => basename(i.AbsolutePath ?? i.Path ?? i.path ?? i.file_path) },
  list_dir: { verb: "reading", target: (i) => basename(i.DirectoryPath ?? i.Path ?? i.path) },
  Edit: { verb: "editing", target: (i) => basename(i.file_path) },
  NotebookEdit: { verb: "editing", target: (i) => basename(i.notebook_path ?? i.file_path) },
  edit_file: { verb: "editing", target: (i) => basename(i.Path ?? i.path ?? i.file_path) },
  replace_file_content: { verb: "editing", target: (i) => basename(i.TargetFile ?? i.Path ?? i.path ?? i.file_path) },
  multi_replace_file_content: { verb: "editing", target: (i) => basename(i.TargetFile ?? i.Path ?? i.path ?? i.file_path) },
  Write: { verb: "writing", target: (i) => basename(i.file_path) },
  write_file: { verb: "writing", target: (i) => basename(i.Path ?? i.path ?? i.file_path) },
  write_to_file: { verb: "writing", target: (i) => basename(i.TargetFile ?? i.Path ?? i.path ?? i.file_path) },
  Bash: { verb: "running", target: (i) => firstWord(i.command) },
  PowerShell: { verb: "running", target: (i) => firstWord(i.command) },
  run_command: { verb: "running", target: (i) => firstWord(i.CommandLine ?? i.command) },
  // Codex's shell calls: the rollout's `exec_command` (`cmd`) and `shell_command`, and the
  // app-server's `commandExecution`. Without these the strip said "Running exec_command…" (#1029).
  exec_command: { verb: "running", target: (i) => firstWord(i.cmd) },
  shell_command: { verb: "running", target: (i) => firstWord(i.command) },
  commandExecution: { verb: "running", target: (i) => firstWord(i.command) },
  Grep: { verb: "searching", target: (i) => i.pattern },
  Glob: { verb: "searching", target: (i) => i.pattern },
  grep_search: { verb: "searching", target: (i) => i.Query ?? i.query ?? i.pattern },
  find_by_name: { verb: "searching", target: (i) => i.Pattern ?? i.pattern },
  WebSearch: { verb: "searching", target: (i) => i.query },
  search_web: { verb: "searching", target: (i) => i.query },
  WebFetch: { verb: "fetching", target: (i) => host(i.url) },
  read_url_content: { verb: "fetching", target: (i) => host(i.Url ?? i.url) },
  Task: { verb: "delegating", target: (i) => i.description ?? i.subagent_type },
  invoke_subagent: { verb: "delegating", target: (i) => i.Role ?? i.TypeName },
  TodoWrite: { verb: "planning" },
  update_steps: { verb: "planning" },
  call_mcp_tool: { verb: "working", target: (i) => (typeof i.ServerName === "string" && typeof i.ToolName === "string" ? `${i.ServerName}.${i.ToolName}` : i.ToolName ?? i.ServerName) },
  list_resources: { verb: "working", target: (i) => (typeof i.ServerName === "string" ? `${i.ServerName}.list_resources` : undefined) },
  read_resource: { verb: "working", target: (i) => (typeof i.ServerName === "string" ? `${i.ServerName}.read_resource` : undefined) },
};

/**
 * The basename, splitting on both separators regardless of the machine's own path style.
 *
 * A daemon on Windows and a viewer on macOS are the ordinary case here, so the client cannot use
 * its own platform's separator — and it must not *resolve* the path either. This is a display
 * slice of a string the model chose.
 */
function basename(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const cut = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
  const tail = cut === -1 ? value : value.slice(cut + 1);
  return tail === "" ? value : tail;
}

/** The command, not its arguments — `pnpm` rather than eighty characters of flags. */
function firstWord(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const word = value.trim().split(/\s+/u, 1)[0];
  return word === "" ? undefined : word;
}

/** The host, or the whole string when it does not parse — never a thrown `URL` error. */
function host(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

/**
 * `limit` characters at most, ending in an ellipsis when something was cut.
 *
 * Counted in **code points**, not UTF-16 units: `slice` at a fixed index can land between the halves
 * of a surrogate pair and leave a lone one, which renders as `�`. Model output contains emoji as a
 * matter of routine, so that is the ordinary case rather than a hostile one. `Array.from` is the
 * cheap fix and is only paid on the strings that actually overflow.
 */
function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const points = Array.from(text);
  if (points.length <= limit) return text;
  return `${points.slice(0, limit - 1).join("")}…`;
}

function trim(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).replace(/\s+/gu, " ").trim();
  if (text === "") return undefined;
  return clip(text, TARGET_LIMIT);
}

/**
 * The last thing the model actually said, out of a run that may be paragraphs long.
 *
 * The **last** line rather than the first: the strip is what is happening now, and the head of a
 * long run is what happened a minute ago. The tail is routinely a half-finished sentence, because a
 * chunk is a fragment — which is what the reader wants, and what Claude Code shows.
 */
function lastLine(run: string): string | undefined {
  const lines = run.split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const text = lines[i]!.replace(/\s+/gu, " ").trim();
    if (text !== "") return clip(text, THOUGHT_LIMIT);
  }
  return undefined;
}

function dataOf(event: SessionEventMsg): Record<string, unknown> {
  const data = event.event.data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
}

function idOf(data: Record<string, unknown>): string | undefined {
  const raw = data.toolCallId ?? data.id;
  return typeof raw === "string" && raw !== "" ? raw : undefined;
}

/**
 * What to show above the composer, or `{kind: "idle"}` for "show nothing".
 *
 * Two passes, both bounded by the current turn:
 *
 * **Backwards, to find the turn.** The first `state_update` reached is the newest one in the array,
 * and it is the turn's *start* rather than merely the last thing said about the turn: the daemon
 * publishes that edge exactly once per turn (`activity.rs`'s
 * `a_running_session_does_not_re_announce_itself_on_every_event`) and publishes it when it ingests
 * the prompt, so everything below it in the array is this turn's work and everything above it
 * belongs to the turn before — which is what the scrollback is for. **No `state_update` at all is
 * `idle`**, covering two real cases and not a bug: a daemon older than the event, and a mirrored
 * conversation, which deliberately publishes no state because a re-read transcript is not a running
 * session. **A `user_message` no longer stops this scan** — see the comment at the loop: the edge is
 * published after the *first* prompt of a turn, so a turn carrying two (concurrent senders, or a
 * queue flush) put a prompt below its own edge and the strip read `idle` while the agent worked.
 *
 * **Forwards, over that turn**, to find the call still in flight — the newest `tool_call` with no
 * matching `tool_result`. Forwards specifically so the pairing is the one `convert.ts` does:
 * `takeCall` spends each result on the **oldest** unsettled call of that id, because a `toolCallId`
 * is not unique and `call A, call B, result` settles `A`. A backward scan is the cheaper shape and
 * was the first one written, but it can only spend a result on the *newest* preceding call, so on a
 * reused id the two surfaces disagree about which call is running — and two pairings of the same
 * events that disagree is a bug that shows up on one vendor and nowhere else. Both directions are
 * bounded by the same turn, so the order is free and the agreement is not.
 *
 * With no call in flight, the turn reads as `thinking` when its **newest** event was a thought, and
 * `working` otherwise. Answer text and tool calls clear the thought, while usage reports leave it alone.
 *
 * The forward pass costs one turn's events however long the session is. The backward one does too
 * whenever an edge exists, and is walked to the start when none does — a mirror, an assistant-only
 * archive, or a daemon older than `state_update` — to answer `idle`. That walk is over the array the
 * pane has already windowed (see {@link WINDOW_STEP}), and it is the price of not stopping at a
 * prompt, which is what made a multi-prompt turn read as idle.
 */
export function sessionActivity(events: readonly SessionEventMsg[]): SessionActivity {
  let state: string | undefined;
  let since = "";
  /** The first event of the turn: one past the edge that announced it. */
  let start = 0;

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    const kind = event.event.kind;
    if (kind === "state_update") {
      const data = dataOf(event);
      state = typeof data.state === "string" ? data.state : undefined;
      since = event.ts;
      start = i + 1;
      break;
    }
    /*
      **A `user_message` used to stop this scan, and that was wrong whenever a turn had more than
      one prompt in it.**

      The rule it encoded — "the prompt that opened this turn, reached with no edge above it, so
      nothing has announced a turn" — assumes one `user_message` per turn. Two break it, because the
      daemon's edge is published after the *first* one: `user_message`, `state_update(running)`,
      `user_message`. Scanning back from the end then hit the second prompt and gave up, so the strip
      read `idle` for the whole of a turn that was plainly running.

      Reachable on `main` already, whenever two people send at once, and reachable *every time* once
      a queue flush delivers a batch (design 2026-09-01) — which is what made it worth fixing rather
      than noting. Found by an independent review of that change.

      The cost of scanning past prompts is bounded and was already accepted: a transcript carrying no
      `state_update` at all — a mirror, or a daemon older than the event — is now walked to the start
      to answer `idle`, which is the same walk the header already documents for an assistant-only
      archive, over an array the pane has already windowed.
    */
  }

  if (state === undefined || state === "idle") return { kind: "idle" };
  if (state === "requires_action") return { kind: "requires_action", since };
  if (state !== "running") return { kind: "idle" };

  /** Calls awaiting a result, in the order they were made — `takeCall`'s candidate list. */
  const unsettled: { id?: string; data: Record<string, unknown> }[] = [];
  /** Whether the *newest* event of the turn was a thought - see the tail of this function. */
  let thinking = false;
  /** The current thought, assembled from streamed pieces. */
  let run = "";
  /** See `progressAt` on the result. Read before the subagent skip: their work is progress too. */
  let progressAt = since;
  /** See `after` on the result: the call the newest event settled, if it was a result. */
  let after: string | undefined;

  for (let i = start; i < events.length; i += 1) {
    const event = events[i]!;
    progressAt = event.ts;
    // What a subagent is doing is not what this session is doing (#1033).
    if (isSubagentEvent(event)) continue;
    after = undefined;
    const kind = event.event.kind;
    const data = dataOf(event);

    // Usage and repeated running notifications do not change the current work.
    if (kind === "usage_update" || (kind === "state_update" && data.state === "running")) continue;
    const piece = thinkingPiece(kind, data);
    if (piece && data.completed !== true) {
      thinking = true;
      run = piece.continues ? run + piece.text : piece.text;
      continue;
    }
    /*
     * The wordless half of the same signal, and the reason the line is not blank during the pause a
     * user actually notices: `claude` reasons for seconds before it emits a `thinking` block, and
     * until this arm the only thing that could be said about that gap was `Working…`.
     *
     * It sets the flag and deliberately leaves `run` alone rather than clearing it. A heartbeat is
     * not a *new* thought, so it must neither invent a quote nor drop one -- clearing here would
     * make a heartbeat that lands after the words downgrade `Thinking… <words>` to a bare
     * `Thinking…`, which reads as the model having stopped saying anything.
     */
    if (isThinkingHeartbeat(kind, data)) {
      thinking = true;
      continue;
    }
    thinking = false;
    run = "";

    if (kind === "tool_call") {
      unsettled.push({ id: idOf(data), data });
      continue;
    }

    if (kind === "tool_result") {
      const id = idOf(data);
      // Oldest first, as `takeCall` does. A result with no id cannot be attributed to one call over
      // another, so it retires the oldest outstanding rather than being dropped — the alternative
      // leaves a finished call spinning forever.
      const at = id === undefined ? (unsettled.length > 0 ? 0 : -1) : unsettled.findIndex((c) => c.id === id);
      if (at !== -1) {
        const name = unsettled[at]!.data.name;
        if (typeof name === "string" && name !== "") after = trim(name);
        unsettled.splice(at, 1);
      }
      continue;
    }
  }

  const call = unsettled[unsettled.length - 1];
  if (call) return { kind: "running", since, progressAt, ...describe(call.data) };
  if (!thinking) {
    return after === undefined
      ? { kind: "running", since, progressAt, verb: "working" }
      : { kind: "running", since, progressAt, verb: "working", after };
  }
  const thought = lastLine(run);
  // Omitted rather than set to `undefined` when there is nothing to quote: an emitter that opens a
  // stream with an empty chunk is thinking, and `Thinking…` is the true thing to say about it.
  return thought === undefined
    ? { kind: "running", since, progressAt, verb: "thinking" }
    : { kind: "running", since, progressAt, verb: "thinking", thought };
}

/**
 * Whether the newest round has a lifecycle edge — the difference between "the session says this round
 * is idle" and "nothing has said anything about this round".
 *
 * {@link sessionActivity} folds both into `idle`, which is right for the activity line: there is
 * nothing to show either way. It is wrong for the round header, which infers `cancelled` for a
 * round that stopped on work — an inference that needs "stopped" to be a fact. A mirrored
 * conversation publishes no `state_update` (a re-read transcript is not a running session, see
 * `cadre_protocol::lifecycle`), so its newest round may be in flight right now and read `idle` here
 * all the same; calling it cancelled was a live human-driven session reading "cooked for 8m 6s,
 * 9 tool uses, cancelled" mid-tool.
 *
 * **Per round, not per transcript.** An edge older than the newest prompt is a fact about an earlier
 * round: a conversation CADRE once ran (edges throughout) that a person then resumed in a terminal
 * (mirrored from there on) has plenty of edges and none about the round in flight. The daemon
 * publishes `running` when it ingests a prompt and `idle` when the turn settles, so a round it saw
 * has an edge at or below its prompt and one it never saw has none; the scan stops at the newest
 * prompt for that reason. Native Claude and Codex completion records also establish a
 * completed mirror turn, provided no newer work followed them. A second prompt landing inside a
 * running turn sits below its edge too, but
 * that round reads `running` to `sessionActivity`, and the header only asks this once it does not.
 */
function isTurnCompletion(phase: unknown): boolean {
  return phase === "turn_duration" || phase === "away_summary" || phase === "task_complete" ||
    phase === "turn_aborted" || phase === "turn/completed";
}

export function lifecycleKnown(events: readonly SessionEventMsg[]): boolean {
  let newerWork = false;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (isSubagentEvent(event)) continue;
    const kind = event.event.kind;
    if (kind === "state_update") return true;
    if (kind === "user_message") return false;
    // Native turn completion records arrive without a CADRE lifecycle edge.
    const phase = kind === "status" ? dataOf(event).phase : undefined;
    if (!newerWork && isTurnCompletion(phase)) return true;
    if (kind === "assistant_text" || kind === "tool_call" || kind === "tool_result"
      || kind === "agent_thought_chunk" || kind === "permission_request" || kind === "agent_question"
      || (kind === "status" && (phase === "thinking" || phase === "task_started" || phase === "turn/started"
        || phase === "thinking_tokens" || phase === "responding"))) newerWork = true;
  }
  return false;
}

function describe(data: Record<string, unknown>): { verb: ActivityVerb; target?: string; toolCallId?: string } {
  const name = typeof data.name === "string" ? data.name : "";
  const input = typeof data.input === "object" && data.input !== null ? (data.input as Record<string, unknown>) : {};
  const known = TOOLS[name];
  const toolCallId = idOf(data);
  const acpKind = typeof data.kind === "string" && data.kind !== "" ? data.kind : undefined;
  if (name === "exec" || name.startsWith("functions.") || name.startsWith("mcp__") || name === "apply_patch" || name === "fileChange" || (!known && acpKind !== undefined)) {
    const description = describeTool(name, data.input, acpKind ? { cadre: { acpKind } } : undefined);
    const verbs: Partial<Record<typeof description.verb, ActivityVerb>> = {
      ran: "running", read: "reading", viewed: "reading", edited: "editing", created: "writing", deleted: "editing", wrote: "writing",
      searched: "searching", searchedWeb: "searching", fetched: "fetching", delegated: "delegating", called: "working",
    };
    const activity = (description.activities ?? [description]).find((item) => verbs[item.verb]);
    const verb = activity && verbs[activity.verb];
    if (activity && verb) {
      const target = trim(activity.filePath ? basename(activity.filePath) : activity.kind === "shell" ? firstWord(activity.target) : activity.target);
      return { verb, target, toolCallId };
    }
  }
  if (known) {
    const target = known.target ? trim(known.target(input)) : undefined;
    return { verb: known.verb, target, toolCallId };
  }
  // An unknown tool reads as `Running <name>` rather than vanishing. `title` first, because an
  // adapter that set one wrote it for a human; the bare name is the floor.
  return { verb: "running", target: trim(data.title) ?? trim(name), toolCallId };
}

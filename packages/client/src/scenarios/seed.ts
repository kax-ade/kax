import type {
  MachineInfo,
  PathStyle,
  PresenceViewer,
  SessionEventMsg,
  SessionSummary,
  Vendor,
  Viewer,
} from "@cadre/protocol";
import type { StoreApi } from "zustand/vanilla";
import type { DirEntry, FileSystem } from "../fs/types.js";
import type { MachineRow } from "../store/context.js";
import type { SessionState } from "../store/store.js";

export const FIXED_NOW = "2026-06-15T09:30:00.000Z";
const BASE_TIME = Date.parse(FIXED_NOW);

export type SeedTranscriptEvent = {
  kind: SessionEventMsg["event"]["kind"];
  data: unknown;
  /**
   * Override the event's timestamp.
   *
   * Defaults to `FIXED_NOW` plus the sequence number, which is what a transcript this client
   * streamed itself looks like. The one case that needs otherwise is a **mirror replay**: the
   * daemon stamps a tailed transcript's events with the clock at the moment the tailer *read* the
   * line, so a first attach delivers a week-old conversation as events that all claim "now". Only
   * an explicit `ts` can pose that, and without it a scenario cannot show a discovered session's
   * row at all - it would date from the fixture instant instead.
   */
  ts?: string;
};

function fixedTimestamp(offsetSeconds: number): string {
  return new Date(BASE_TIME + offsetSeconds * 1000).toISOString();
}

/**
 * An ISO timestamp `minutes` before the wall clock.
 *
 * The chat list dates a row relatively ("2m ago"), against `Date.now()`, so a fixture pinned to
 * `FIXED_NOW` would render the same absolute date on every row and show nothing about the ordering
 * the design asks for. Seeding relative to now keeps the *rendered string* stable - which is what a
 * screenshot and a DOM assertion actually read - where a fixed instant would not.
 */
export function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

/**
 * A wall-clock time on a **local calendar day** relative to today: `dayAt(1, 9, 15)` is 09:15
 * yesterday.
 *
 * For the time separators, which are the one fixture where neither {@link FIXED_NOW} nor
 * {@link minutesAgo} works. A separator's day word is chosen against `Date.now()`, so a fixture
 * pinned to `FIXED_NOW` would only ever exercise the *absolute date* branch — the two branches worth
 * looking at, `Today` and `Yesterday`, would never appear in a shot. And `minutesAgo` moves the
 * clock time with the run, so the rendered string would differ between two captures of the same
 * scenario.
 *
 * This holds both still: the day label is fixed because the offset is in whole local days, and the
 * time is fixed because the hour and minute are given rather than derived. `setDate` after
 * `setHours` so a DST boundary between then and now shifts the label, not the printed time.
 */
export function dayAt(daysAgo: number, hour: number, minute: number): string {
  const at = new Date();
  at.setHours(hour, minute, 0, 0);
  at.setDate(at.getDate() - daysAgo);
  return at.toISOString();
}

/**
 * The `startedAt` every seeded session gets unless it says otherwise.
 *
 * Recent, and **shared**. Both halves are load-bearing:
 *
 * - *recent*, because the chat list now hides sessions outside a horizon measured against the wall
 *   clock, and {@link FIXED_NOW} is months in the past -- a fixture pinned to it would be filtered
 *   out of every scenario and every sidebar test, which reads as the feature being broken rather
 *   than as it working;
 * - *shared*, computed once and handed to every caller, because a per-call `minutesAgo` would give
 *   each seeded session a timestamp a millisecond or two later than the one before it. Ties are what
 *   `FIXED_NOW` produced, and a stable sort leaves tied rows in seed order; breaking the ties would
 *   silently reverse the order of every list that relies on it.
 *
 * Lazy rather than computed at import, so it dates from the first session a page seeds rather than
 * from whenever the module happened to be pulled in.
 */
let defaultStart: string | undefined;
function defaultStartedAt(): string {
  defaultStart ??= minutesAgo(11);
  return defaultStart;
}

/**
 * `MachineRow`, not `MachineInfo`: a local daemon also reports `unavailable` - the vendors it cannot
 * launch, with the resolver's own reason - and the terminal notes read it to tell a missing CLI from
 * a missing `node-pty`. A scenario that could not seed it could not pose the case at all.
 */
export function seedMachines(store: StoreApi<SessionState>, machines: MachineRow[]): void {
  store.getState().setMachines(machines);
}

export function seedSession(
  store: StoreApi<SessionState>,
  summary: SessionSummary,
  options: { active?: boolean } = {},
): void {
  store.getState().applyEvent({
    type: "session.lifecycle",
    sessionId: summary.sessionId,
    change: summary.status === "error" ? "error" : summary.status === "ended" ? "ended" : "created",
    summary,
  });
  if (options.active) store.getState().setActiveSession(summary.sessionId);
}

export function seedTranscript(
  store: StoreApi<SessionState>,
  sessionId: string,
  events: SeedTranscriptEvent[],
): void {
  events.forEach(({ ts, ...event }, seq) => {
    store.getState().applyEvent({
      type: "session.event",
      sessionId,
      seq,
      ts: ts ?? fixedTimestamp(seq),
      // Destructured, so the seed-only `ts` cannot ride along inside the wire event, whose shape
      // is exactly `{ kind, data }`.
      event,
    });
  });
}

export function seedPresence(
  store: StoreApi<SessionState>,
  sessionId: string,
  viewers: PresenceViewer[],
): void {
  store.getState().applyEvent({ type: "presence", sessionId, viewers });
}

export function seedTurn(
  store: StoreApi<SessionState>,
  sessionId: string,
  holder: Viewer | null,
  expiresAt: string | null,
): void {
  store.getState().applyEvent({ type: "turn", sessionId, holder, expiresAt });
}

export function machine(
  id: string,
  name: string,
  online: boolean,
  capabilities: Vendor[],
  /**
   * How this machine spells its paths. Stated by the fixtures rather than defaulted, because the
   * fixtures' `C:/work/cadre` is a claim about the *machine*, and leaving it to be inferred is what
   * made the whole workbench suite a statement about the OS the browser happened to be on (#33).
   * Omit it to fixture the machine that has not said - a daemon older than the field.
   */
  pathStyle?: PathStyle,
  /**
   * The name fields beyond the one on screen: what the machine's daemon advertises for itself, and
   * whether `name` is this workspace's own choice over it.
   *
   * Omitted fixtures a relay that predates configurable names, which is the state every existing
   * scenario is describing and must keep describing -- `defaultName` absent is what the General
   * section renders its "we cannot say what the default is" line for.
   */
  names?: { defaultName?: string; nameOverridden?: boolean },
  /**
   * Who owns this machine, which is what a **mirrored** transcript is labelled from: those turns
   * carry no author, and only the owner can reach that host's keyboard.
   *
   * Omit it to fixture a relay that predates the field — a real state, and the one the fallback
   * label exists for, so at least one fixture machine should keep it absent.
   */
  owner?: { userId: string; name?: string },
): MachineInfo {
  return {
    machineId: id,
    name,
    online,
    lastSeenAt: FIXED_NOW,
    capabilities,
    ...(pathStyle === undefined ? {} : { pathStyle }),
    ...(names?.defaultName === undefined ? {} : { defaultName: names.defaultName }),
    ...(names?.nameOverridden === undefined ? {} : { nameOverridden: names.nameOverridden }),
    ...(owner === undefined ? {} : { ownerUserId: owner.userId }),
    ...(owner?.name === undefined ? {} : { ownerName: owner.name }),
  };
}

export function claudeSession(
  id: string,
  cwd: string,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    sessionId: id,
    machineId: "machine-local",
    vendor: "claude",
    cwd,
    name: id,
    status: "running",
    startedAt: defaultStartedAt(),
    lastSeq: -1,
    state: "alive",
    tracked: true,
    ...overrides,
  };
}

/**
 * A conversation nothing is executing — discovered on disk, its process long gone.
 *
 * The state the old model could not represent at all: `human-started` made it read-only forever,
 * and `app-managed` made a corpse look writable. Here it is neither — it is simply awakenable, and
 * typing into it is what wakes it.
 */
export function deadSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return claudeSession(id, "C:/work/cadre", {
    machineId: "machine-studio",
    state: "dead",
    tracked: false,
    lastSeq: 2,
    ...overrides,
  });
}

export function occupiedSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return claudeSession(id, "C:/work/cadre", {
    machineId: "machine-studio",
    state: "occupied",
    tracked: false,
    occupant: { kind: "process", pid: 4821, cwd: "/home/dev/acme", processName: "claude.exe" },
    // **No `mode`**, which is what the daemon actually stamps (`discoveredSummary`, `manager.ts`):
    // nothing of CADRE's executes this conversation, so it has no binding and therefore no mode.
    lastSeq: 2,
    ...overrides,
  });
}

/**
 * A mirrored transcript, shaped exactly as the tail adapters emit one: the human turns carry
 * **no author at all**.
 *
 * That is not an omission in the fixture - a vendor transcript on disk records no identity for
 * whoever typed, so `adapter/src/mirror/transcript.ts` deliberately emits none rather than the
 * `{ userId: "human", name: "human" }` placeholder it used to invent. Which side these turns land
 * on is therefore decided by the *session*: typed at this machine, or mirrored from another.
 */
export function mirrorTranscriptSample(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    { kind: "user_message", data: { text: "Why is the archive reader failing to unwrap the second epoch?" } },
    {
      kind: "assistant_text",
      data: {
        text:
          "The unwrap list is filtered to the archive's `currentKeyId`, so a chunk written under an "
          + "earlier epoch has no key to open it. The manifest carries every epoch's wrap; the reader "
          + "just never looks past the current one.",
      },
    },
    { kind: "user_message", data: { text: "Fix it and add the regression." } },
    { kind: "assistant_text", data: { text: "Selecting the unwrap by the chunk's own `keyId` now." } },
  ];
}

/**
 * One short prompt and one long one, with an even longer agent reply between them.
 *
 * Both human turns render in full now (#1078, the owner: "always show full user prompt"). The long
 * turn is 300-odd characters of ordinary typed prose, which is exactly the shape that used to fold:
 * real transcripts run 290-499 characters with nothing injected, so they buried the reply the
 * reader came for - and the owner's answer is that the wall is the message, so the transcript shows
 * it whole. What the fixture still proves is the *other* half of the old rule: the agent's reply is
 * longer than the prompt and is drawn whole too, in the same shot.
 */
export function longPromptTranscriptSample(): SeedTranscriptEvent[] {
  return [
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Where does the relay stamp sender identity?" } },
    { kind: "assistant_text", data: { text: "In `forward.ts`, on the way out - the client's claim is discarded." } },
    {
      kind: "user_message",
      data: {
        userId: "gui-scenario",
        name: "You",
        /*
          Long enough to have been clamped **at the full width of the pane**, which is what the
          measure is now: a bubble is the pane less a gutter rather than a fixed 75-character
          column. At 384 characters this folded into a preview until the measure widened, at which
          point it stopped - the case survived, the fixture no longer reached it, and the test that
          read "expanded is taller than collapsed" went green-adjacent by measuring two identical
          boxes. That test is gone with the clamp (#1078); the length stays, so the scenario still
          exercises a prompt several times taller than the short turn above it. Sized against the
          1280px viewport the suite runs at, with room to spare.
        */
        text:
          "1. we should only show the files related to the current project in the file explorer. "
          + "2. human turns in a mirrored session are mine, so they belong on the right, not on the "
          + "left under a made-up name. 3. a long prompt like this one should collapse to a preview "
          + "with a control to open it, because right now it pushes the answer I am reading off the "
          + "bottom of the pane every single time. 4. the same is true when I come back to a "
          + "conversation the next morning and scroll up through it: every one of my own turns is a "
          + "wall of text I have already read, and the thing I am actually looking for is the reply "
          + "underneath it, so the prompts should be the part that folds away. 5. none of this "
          + "should change what the agent said, which I do want in full, however long it runs.",
      },
    },
    // Longer than the prompt above on purpose, and drawn whole too: the agent's answer is what the
    // reader is here for, and one shot shows both rules.
    {
      kind: "assistant_text",
      data: {
        text:
          "Taking them in order. The explorer now scopes to whichever entry the switcher has "
          + "selected, so a project's worktrees are the only roots and an unregistered directory is "
          + "its own entry rather than a stray sibling. Mirrored human turns carry no author at all "
          + "now, and the client decides ownership from the session's class and machine. The prompt "
          + "above is the third one, folded.",
      },
    },
  ];
}

/**
 * A turn in flight: a plan, two sub-agents, and a file being read right now.
 *
 * The `state_update` and the delegations carry timestamps relative to **now** rather than the
 * fixture clock, because the strip they feed shows elapsed time. A fixed 2026-06 timestamp would
 * render "1274:03" in every screenshot and change on every run, which is the opposite of the
 * determinism a fixture is for.
 *
 * @param secondsIn how long the turn has been going when the shot is taken.
 */
export function agentActivityTranscript(secondsIn = 12): SeedTranscriptEvent[] {
  const ago = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();
  return [
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Port the activity strip and wire the interrupt." }, ts: ago(secondsIn + 1) },
    { kind: "state_update", data: { state: "running" }, ts: ago(secondsIn) },
    {
      kind: "plan",
      data: {
        entries: [
          { content: "Derive the activity from the transcript", status: "completed", priority: "high" },
          { content: "Emit a plan for Claude's TodoWrite", status: "completed", priority: "high" },
          { content: "Mount the strip above the composer", status: "in_progress", priority: "high" },
          { content: "Wire session.interrupt end to end", status: "pending", priority: "medium" },
          { content: "Screenshot every new scenario", status: "pending", priority: "low" },
        ],
      },
      ts: ago(secondsIn - 1),
    },
    { kind: "tool_call", data: { toolCallId: "task-1", name: "Task", input: { description: "audit the transport for the same defect", subagent_type: "Explore" } }, ts: ago(secondsIn - 2) },
    { kind: "tool_call", data: { toolCallId: "task-2", name: "Task", input: { description: "sweep the i18n catalogs", subagent_type: "general-purpose" } }, ts: ago(secondsIn - 3) },
    { kind: "tool_result", data: { toolCallId: "task-2", output: "both catalogs carry every key" }, ts: ago(secondsIn - 4) },
    { kind: "assistant_text", data: { text: "The catalogs agree. Reading the converter now to suppress the raw TodoWrite pair." }, ts: ago(secondsIn - 5) },
    { kind: "tool_call", data: { toolCallId: "tool-9", name: "Read", input: { file_path: "packages/client/src/components/transcript/convert.ts" } }, ts: ago(2) },
  ];
}

/**
 * Every state a tool row has, in one live round (#1029): a long command, long output with a
 * 500-character line, a Codex call that failed, a group of commands, and a call still in flight.
 *
 * The long line is the point of the shot. Codex's own desktop app cuts it at the card's edge and
 * hangs a horizontal scrollbar under it; here it has to wrap, and `e2e/tool-row-wrap.spec.ts`
 * measures that it does.
 */
export function toolRowsTranscript(secondsIn = 40): SeedTranscriptEvent[] {
  const ago = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();
  const longLine = `WARNING: The script httpx2.exe is installed in 'C:\\Users\\you\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\python\\Scripts' which is not on PATH. ${"Consider adding this directory to PATH or, if you prefer to suppress this warning, use --no-warn-script-location. ".repeat(4)}`;
  const longOutput = [
    "Collecting openai",
    "  Downloading openai-2.13.1-py3-none-any.whl (1.1 MB)",
    longLine,
    ...Array.from({ length: 24 }, (_, index) => `  Installing dependency ${index + 1}/24 ... done`),
    "Successfully installed anyio-4.15.1 h11-0.16.0 httpcore2-2.13.1 httpx2-2.13.1 idna-3.20 jiter-0.11 openai-2.13.1",
  ].join("\n");
  const longCommand =
    "$outDir = 'C:\\Users\\you\\.codex\\visualizations\\2026\\09\\12\\01a09580-043c-7d30-8b58-2d45f05ea302\\output\\imagegen'; " +
    "New-Item -ItemType Directory -Force -Path $outDir | Out-Null; & python -m openai images generate --model gpt-image-2.5 --size 1024x1024 --quality medium --output $outDir";
  return [
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Generate the 1024x1024 test chart with gpt-image-2.5." }, ts: ago(secondsIn + 1) },
    { kind: "state_update", data: { state: "running" }, ts: ago(secondsIn) },
    { kind: "assistant_text", data: { text: "Generating the test chart with the exact model, at medium quality." }, ts: ago(secondsIn - 1) },
    { kind: "tool_call", data: { toolCallId: "tr-long-cmd", name: "PowerShell", input: { command: longCommand } }, ts: ago(secondsIn - 2) },
    { kind: "tool_result", data: { toolCallId: "tr-long-cmd", output: "Exit code 1\nPython was not found; run without arguments to install from the Microsoft Store, or disable this shortcut from Settings > Apps > Advanced app settings > App execution aliases.", isError: true }, ts: ago(secondsIn - 4) },
    { kind: "assistant_text", data: { text: "`python` is not on PATH here. Installing the dependency into the bundled runtime instead." }, ts: ago(secondsIn - 5) },
    { kind: "tool_call", data: { toolCallId: "tr-long-out", name: "exec_command", input: { cmd: "& 'C:\\Users\\you\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\python\\python.exe' -m pip install openai" } }, ts: ago(secondsIn - 6) },
    { kind: "tool_result", data: { toolCallId: "tr-long-out", output: `Chunk ID: 4f2a\nWall time: 12.4000 seconds\nProcess exited with code 0\nOriginal token count: 812\nOutput:\n${longOutput}\n` }, ts: ago(secondsIn - 18) },
    { kind: "assistant_text", data: { text: "Installed. Checking the key and the output folder before retrying." }, ts: ago(secondsIn - 19) },
    { kind: "tool_call", data: { toolCallId: "tr-g1", name: "Bash", input: { command: "echo $OPENAI_API_KEY | cut -c1-7" } }, ts: ago(secondsIn - 20) },
    { kind: "tool_result", data: { toolCallId: "tr-g1", output: "sk-proj" }, ts: ago(secondsIn - 21) },
    { kind: "tool_call", data: { toolCallId: "tr-g2", name: "Read", input: { file_path: "C:/work/cadre/scripts/imagegen/config.json" } }, ts: ago(secondsIn - 22) },
    { kind: "tool_result", data: { toolCallId: "tr-g2", output: "{\n  \"model\": \"gpt-image-2.5\",\n  \"quality\": \"medium\"\n}" }, ts: ago(secondsIn - 22) },
    { kind: "tool_call", data: { toolCallId: "tr-running", name: "Bash", input: { command: "python scripts/imagegen/generate.py --size 1024x1024 --quality medium" } }, ts: ago(3) },
  ];
}

/**
 * One group header per summary case (#1094), each run split from the next by a line of speech so
 * `planAgentRun` draws them as separate groups: three commands, two edits, two subagents, a two-verb
 * run, a five-verb run (which names two and counts the rest), the same shape under a thought (so the
 * summary is drawn after a label), and a mixed run still in flight. Claude's tool names, so every
 * verb is reachable.
 */
export function toolSummaryTranscript(secondsIn = 60): SeedTranscriptEvent[] {
  const ago = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();
  let n = 0;
  /** `output: null` leaves the call without a result, so it is still in flight. */
  const call = (name: string, input: Record<string, unknown>, output: string | null, at: number): SeedTranscriptEvent[] => {
    const id = `ts-${(n += 1)}`;
    return [
      { kind: "tool_call", data: { toolCallId: id, name, input }, ts: ago(at) },
      ...(output === null ? [] : [{ kind: "tool_result" as const, data: { toolCallId: id, output }, ts: ago(at - 1) }]),
    ];
  };
  const bash = (command: string, at: number, output: string | null = "ok") => call("Bash", { command }, output, at);
  const edit = (file: string, at: number) => call("Edit", { file_path: file, old_string: "a", new_string: "b" }, "ok", at);
  const read = (file: string, at: number) => call("Read", { file_path: file }, "…", at);
  const grep = (pattern: string, at: number) => call("Grep", { pattern }, "3 matches", at);
  const agent = (description: string, at: number) => call("Agent", { description, subagent_type: "general-purpose", prompt: description }, "done", at);
  const say = (text: string, at: number): SeedTranscriptEvent => ({ kind: "assistant_text", data: { text }, ts: ago(at) });
  return [
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Tidy the reconnect path and its tests." }, ts: ago(secondsIn + 1) },
    { kind: "state_update", data: { state: "running" }, ts: ago(secondsIn) },
    say("Checking the tree first.", secondsIn - 1),
    ...bash("git status", secondsIn - 2), ...bash("git log -3 --oneline", secondsIn - 4), ...bash("pnpm -r typecheck", secondsIn - 6),
    say("Two files need the new order.", secondsIn - 8),
    ...edit("packages/relay/src/forward.ts", secondsIn - 9), ...edit("packages/relay/src/ack.ts", secondsIn - 11),
    say("Splitting the review between two agents.", secondsIn - 13),
    ...agent("Audit the transport for the same defect", secondsIn - 14), ...agent("Sweep the i18n catalogs", secondsIn - 16),
    say("Applying the fix and re-running the suite.", secondsIn - 18),
    ...bash("pnpm --filter @cadre/relay test", secondsIn - 19), ...edit("packages/relay/test/reconnect.test.ts", secondsIn - 21),
    ...bash("pnpm --filter @cadre/relay test reconnect", secondsIn - 23), ...edit("packages/relay/src/forward.ts", secondsIn - 25),
    ...bash("git diff --stat", secondsIn - 27),
    say("Cross-checking the callers before committing.", secondsIn - 29),
    ...bash("rg -n replaceSocket", secondsIn - 30), ...bash("rg -n markDelivered", secondsIn - 32), ...bash("rg -n flushWindow", secondsIn - 34),
    ...edit("packages/relay/src/window.ts", secondsIn - 36), ...edit("packages/relay/src/socket.ts", secondsIn - 38),
    ...read("packages/relay/README.md", secondsIn - 40), ...grep("TODO\\(reconnect\\)", secondsIn - 42),
    ...agent("Check the docs mention the order", secondsIn - 44),
    say("Checking the published notes.", secondsIn - 45),
    // A thought ahead of the calls makes it the group's label, with the summary drawn after it.
    { kind: "agent_thought_chunk", data: { text: "Weighing whether the release notes and the migration guide both need the new reconnect order spelled out" }, ts: ago(secondsIn - 45) },
    ...bash("git log -1 --format=%s", secondsIn - 45), ...bash("git tag --contains HEAD", secondsIn - 45),
    ...edit("docs/migration.md", secondsIn - 45), ...read("docs/release-notes.md", secondsIn - 45),
    ...call("WebFetch", { url: "https://example.com/changelog", prompt: "find the reconnect entry" }, "…", secondsIn - 45),
    ...agent("Draft the migration note", secondsIn - 45),
    say("Last pass while the e2e shard runs.", secondsIn - 46),
    ...bash("pnpm --filter @cadre/relay lint", secondsIn - 47), ...edit("packages/relay/CHANGELOG.md", secondsIn - 49),
    ...bash("pnpm --filter @cadre/client test:e2e --shard 3/4", 2, null),
  ];
}

/**
 * A tool group whose header carries the agent's latest thinking instead of "Ran N commands" (#1029),
 * for either vendor: Codex's reasoning summaries arrive as `thinking` statuses led by a bold title,
 * Claude's thinking as `agent_thought_chunk`s. Two finished groups and one still running, so the shot
 * shows the header both as the turn goes and once it is done — plus a group with no thinking at all,
 * which falls back to the count.
 */
export function toolThinkingTranscript(vendor: "codex" | "claude", secondsIn = 30): SeedTranscriptEvent[] {
  const ago = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();
  const thought = (text: string, at: number): SeedTranscriptEvent =>
    vendor === "codex"
      ? { kind: "status", data: { phase: "thinking", detail: text }, ts: ago(at) }
      : { kind: "agent_thought_chunk", data: { text: text.replace(/\*\*/gu, "") }, ts: ago(at) };
  const run = (id: string, command: string, output: string, at: number): SeedTranscriptEvent[] => [
    { kind: "tool_call", data: { toolCallId: id, name: vendor === "codex" ? "exec_command" : "Bash", input: vendor === "codex" ? { cmd: command } : { command } }, ts: ago(at) },
    { kind: "tool_result", data: { toolCallId: id, output }, ts: ago(at - 1) },
  ];
  return [
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Why does the relay drop the first frame after a reconnect?" }, ts: ago(secondsIn + 1) },
    { kind: "state_update", data: { state: "running" }, ts: ago(secondsIn) },
    thought("**Locating the reconnect path**\n\nThe drop has to happen between the socket swap and the first flush, so I will find where the socket is replaced.", secondsIn - 1),
    ...run("th-1", "rg -n 'replaceSocket' packages/relay/src", "packages/relay/src/forward.ts:88: replaceSocket(next)", secondsIn - 2),
    thought("**Reading the swap and the ack**", secondsIn - 4),
    ...run("th-2", "sed -n 70,120p packages/relay/src/forward.ts", "markDelivered(seq)\nawait socket.write(frame)", secondsIn - 5),
    { kind: "assistant_text", data: { text: "The window is marked delivered before the write resolves. Checking the tests before changing the order." }, ts: ago(secondsIn - 8) },
    ...run("th-3", "ls packages/relay/test", "forward.test.ts\nreconnect.test.ts", secondsIn - 9),
    ...run("th-4", "wc -l packages/relay/test/reconnect.test.ts", "212 packages/relay/test/reconnect.test.ts", secondsIn - 11),
    { kind: "assistant_text", data: { text: "Neither test reconnects mid-window. Writing one that does." }, ts: ago(secondsIn - 13) },
    thought("**Reproducing the drop in a test**\n\nA reconnect with one frame in flight should fail today.", 6),
    ...run("th-5", "pnpm --filter @cadre/relay test reconnect", "✓ 11 passed", 5),
    { kind: "tool_call", data: { toolCallId: "th-6", name: vendor === "codex" ? "exec_command" : "Bash", input: vendor === "codex" ? { cmd: "pnpm --filter @cadre/relay test reconnect -- --grep mid-window" } : { command: "pnpm --filter @cadre/relay test reconnect -- --grep mid-window" } }, ts: ago(2) },
  ];
}

/**
 * A turn that fanned out wide: seven agents still running and twelve finished (#1077).
 *
 * Sized for the Subagents section's three states rather than for a realistic turn - the owner's own
 * scenario is "7 running + 30 completed", and this keeps enough of that shape to show all three
 * without a screenshot of forty identical rows. The running ones carry no `tool_result`, which is
 * what the roster reads as "still working"; the finished ones carry one, and one of those is an
 * error so the completed group is shown to hold a failure too.
 */
export function subagentFanOutTranscript(running = 7, completed = 12): SeedTranscriptEvent[] {
  const ago = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();
  const events: SeedTranscriptEvent[] = [
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Fan this out across the seven subsystems." }, ts: ago(300) },
    { kind: "assistant_text", data: { text: `Spawning ${running + completed} agents - ${running} still running, ${completed} back.` }, ts: ago(299) },
  ];
  for (let i = 0; i < running + completed; i += 1) {
    const call = `fan-${i}`;
    events.push({
      kind: "tool_call",
      data: { toolCallId: call, name: "Agent", input: { description: `${i < running ? "Running" : "Finished"} the ${i}th subsystem` } },
      ts: ago(290 - i),
    });
    if (i >= running) {
      events.push({
        kind: "tool_result",
        data: i === running ? { toolCallId: call, output: "that one did not attach", isError: true } : { toolCallId: call, output: "done", agentId: `fan-child-${i}` },
        ts: ago(200 - i),
      });
    }
  }
  return events;
}

/**
 * A turn with everything the Summary card lists (#1031): a plan mid-way, three delegations - one still
 * running, one back whose child discovery has adopted (`agent-summary-docs`, seeded beside it), one
 * failed - a background command, files written and edited, an image, and an MCP roster. Prose long
 * enough to fill the text column, so a shot shows whether the pinned card sits beside it or over it.
 *
 * @param secondsIn how long the turn has been going when the shot is taken.
 */
export function summaryCardTranscript(secondsIn = 95): SeedTranscriptEvent[] {
  const ago = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();
  const prose =
    "I'll move the plan and the agents into a summary card at the top right of the panel. In a wide "
    + "panel it is pinned beside the conversation and closable; in a narrow one, or when several panels "
    + "share the window, it waits behind the list icon in the header and opens as a popover over the "
    + "transcript. The width comes from a ResizeObserver on the panel itself, never the window.";
  return [
    { kind: "mcp_status", data: { servers: [
      { name: "github", status: "connected", tools: 26 },
      { name: "playwright", status: "connected", tools: 21 },
      { name: "linear", status: "needs-auth" },
    ] }, ts: ago(secondsIn + 5) },
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Move the plan and the agents into a Codex-style summary card." }, ts: ago(secondsIn + 1) },
    { kind: "state_update", data: { state: "running" }, ts: ago(secondsIn) },
    { kind: "assistant_text", data: { text: prose }, ts: ago(secondsIn - 1) },
    {
      kind: "plan",
      data: {
        entries: [
          { content: "Read the refs and the board it replaces", status: "completed", priority: "high" },
          { content: "Derive outputs from the edit tools", status: "completed", priority: "medium" },
          { content: "Build the card and the header toggle", status: "in_progress", priority: "high" },
          { content: "Measure the panel with a ResizeObserver", status: "pending", priority: "medium" },
          { content: "Screenshot wide, narrow and multi-panel", status: "pending", priority: "low" },
        ],
      },
      ts: ago(secondsIn - 2),
    },
    { kind: "tool_call", data: { toolCallId: "sum-a", name: "Agent", input: { description: "Audit the transcript for plan frames" } }, ts: ago(secondsIn - 3) },
    { kind: "tool_call", data: { toolCallId: "sum-b", name: "Agent", input: { description: "Write the zh-CN strings" } }, ts: ago(secondsIn - 4) },
    { kind: "tool_call", data: { toolCallId: "sum-c", name: "Agent", input: { description: "Profile the resize path" } }, ts: ago(secondsIn - 5) },
    { kind: "tool_result", data: { toolCallId: "sum-b", output: "both catalogs carry every key", agentId: "summary-docs" }, ts: ago(secondsIn - 40) },
    { kind: "tool_result", data: { toolCallId: "sum-c", output: "the profiler could not attach", isError: true }, ts: ago(secondsIn - 52) },
    { kind: "tool_call", data: { toolCallId: "sum-sh", name: "Bash", input: { command: "pnpm --filter @cadre/client test:e2e", description: "Run the e2e suite", run_in_background: true } }, ts: ago(secondsIn - 55) },
    { kind: "tool_result", data: { toolCallId: "sum-sh", output: "Command running in background", backgroundTaskId: "bsum1" }, ts: ago(secondsIn - 56) },
    { kind: "tool_call", data: { toolCallId: "sum-w1", name: "Write", input: { file_path: "C:/work/cadre/packages/client/src/components/summary/SummaryCard.tsx", content: "" } }, ts: ago(secondsIn - 60) },
    { kind: "tool_result", data: { toolCallId: "sum-w1", output: "ok" }, ts: ago(secondsIn - 61) },
    { kind: "tool_call", data: { toolCallId: "sum-w2", name: "Edit", input: { file_path: "C:/work/cadre/packages/client/src/components/SessionPanel.tsx", old_string: "a", new_string: "b" } }, ts: ago(secondsIn - 62) },
    { kind: "tool_result", data: { toolCallId: "sum-w2", output: "ok" }, ts: ago(secondsIn - 63) },
    { kind: "tool_call", data: { toolCallId: "sum-w3", name: "Write", input: { file_path: "C:/work/cadre/docs/summary-card.png", content: "" } }, ts: ago(secondsIn - 64) },
    { kind: "tool_result", data: { toolCallId: "sum-w3", output: "ok" }, ts: ago(secondsIn - 65) },
    { kind: "assistant_text", data: { text: `${prose} ${prose}` }, ts: ago(secondsIn - 66) },
  ];
}

/**
 * The same turn, mid-thought instead of mid-tool-call.
 *
 * `agentActivityTranscript` ends on an outstanding `Read`, so its strip reads `Reading convert.ts…`
 * -- which is the right answer there and says nothing about the case this exists for: with no call
 * in flight, the strip quotes the model's newest line instead of the word `Thinking…`. Streamed as
 * chunks rather than emitted as one tail status, because the fragments are the interesting half: a
 * chunk is part of a sentence, and reading only the newest event would put its tail on screen.
 *
 * @param secondsIn how long the turn has been going when the shot is taken.
 */
export function agentThinkingTranscript(secondsIn = 12): SeedTranscriptEvent[] {
  const ago = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();
  return [
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Why is the ack landing before the flush?" }, ts: ago(secondsIn + 1) },
    { kind: "state_update", data: { state: "running" }, ts: ago(secondsIn) },
    { kind: "tool_call", data: { toolCallId: "tool-9", name: "Read", input: { file_path: "packages/relay/src/forward.ts" } }, ts: ago(secondsIn - 1) },
    { kind: "tool_result", data: { toolCallId: "tool-9", output: "markDelivered(seq) runs before socket.write() resolves" }, ts: ago(secondsIn - 2) },
    { kind: "agent_thought_chunk", data: { text: "The window is marked delivered before the socket has written it.\n" }, ts: ago(4) },
    { kind: "agent_thought_chunk", data: { text: "So either the ack moves behind the flush callb" }, ts: ago(3) },
    { kind: "agent_thought_chunk", data: { text: "ack, or the frame is held until the peer says it has it and the window can move on to the next one" }, ts: ago(2) },
  ];
}

/**
 * A turn stuck on one step (#1396): `sleep 900` started `minutesIn` minutes ago, and nothing since.
 * Stamped relative to the moment it is seeded, because the stall notice compares the two.
 */
export function agentStalledTranscript(minutesIn = 12): SeedTranscriptEvent[] {
  const ago = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();
  const started = minutesIn * 60;
  return [
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Run the long soak test and tell me what it prints." }, ts: ago(started + 8) },
    { kind: "state_update", data: { state: "running" }, ts: ago(started + 7) },
    { kind: "assistant_text", data: { text: "Starting the soak test now." }, ts: ago(started + 2) },
    { kind: "tool_call", data: { toolCallId: "tool-sleep", name: "Bash", input: { command: "sleep 900" } }, ts: ago(started) },
  ];
}

/**
 * A turn that left work going in the background (#1387): an image Asset Studio finished, one it is
 * still drawing, one the provider refused, an Unreal build nothing has been heard of for twelve
 * minutes, and a dev server in a background shell. The agent ended its turn; the background-tasks
 * row is what answers "is the image done yet?".
 */
export function backgroundTasksTranscript(): SeedTranscriptEvent[] {
  const ago = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();
  const answer = (value: unknown) => JSON.stringify([{ type: "text", text: JSON.stringify(value, null, 2) }]);
  const op = (id: string, status: string, prompt: string, extra: Record<string, unknown> = {}) =>
    ({ id, kind: "create", status, projectId: "proj-knights", prompt, createdAt: ago(900), ...extra });
  const tool = (id: string, name: string, output: unknown, seconds: number): SeedTranscriptEvent[] => [
    { kind: "tool_call", data: { toolCallId: id, name, input: {} }, ts: ago(seconds) },
    { kind: "tool_result", data: { toolCallId: id, output: answer(output), isError: false }, ts: ago(seconds) },
  ];
  const GEN = "mcp__cadre__asset_studio__generate_image";
  const POLL = "mcp__cadre__asset_studio__operation_status";
  return [
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Draw the knight set, and build the editor while you are at it." }, ts: ago(905) },
    { kind: "state_update", data: { state: "running" }, ts: ago(904) },
    ...tool("gen-idle", GEN, op("op-idle", "queued", "Knight, idle pose, side view, 64px pixel art"), 890),
    ...tool("gen-walk", GEN, op("op-walk", "queued", "Knight, walk cycle, 8 frames, 64px pixel art"), 885),
    ...tool("gen-dragon", GEN, op("op-dragon", "queued", "Dragon boss, breathing fire"), 880),
    ...tool("build", "mcp__cadre__unreal_build__build", { id: "run-lq3k2x9a-1f2e3d4c", kind: "build", label: "Build KnightsEditor Development", state: "running", createdAt: ago(760), startedAt: ago(755) }, 750),
    { kind: "tool_call", data: { toolCallId: "dev", name: "Bash", input: { command: "pnpm dev", description: "Start the game's web preview", run_in_background: true } }, ts: ago(740) },
    { kind: "tool_result", data: { toolCallId: "dev", output: "Command running in background with ID: b7x2k", backgroundTaskId: "b7x2k" }, ts: ago(740) },
    ...tool("poll-idle", POLL, op("op-idle", "completed", "Knight, idle pose, side view, 64px pixel art", { startedAt: ago(889), finishedAt: ago(700), resultVersionId: "v-idle" }), 690),
    ...tool("poll-dragon", POLL, op("op-dragon", "failed", "Dragon boss, breathing fire", { startedAt: ago(879), finishedAt: ago(695), error: { code: "PROVIDER", message: "The image provider refused the prompt." } }), 690),
    ...tool("poll-walk", POLL, op("op-walk", "running", "Knight, walk cycle, 8 frames, 64px pixel art", { startedAt: ago(700) }), 60),
    { kind: "assistant_text", data: { text: "The idle pose is done (version v-idle). The dragon was refused by the provider; the walk cycle is still drawing." }, ts: ago(58) },
    { kind: "state_update", data: { state: "idle", stopReason: "end_turn" }, ts: ago(57) },
  ];
}

/**
 * A short human turn, a long agent one, and a tool call between them.
 *
 * The lengths are the point: a chat layout is only legible if a one-line question and a paragraph
 * of answer both look right, so the sample carries one of each rather than six lines of the same
 * size. Every transcript screenshot is shot through this.
 */
export function transcriptSample(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Review the sidebar layout." } },
    { kind: "assistant_text", data: { text: "I found the session list and transcript rendering paths." } },
    { kind: "tool_call", data: { toolCallId: "tool-1", name: "Read", input: { file_path: "packages/client/src/App.tsx" } } },
    { kind: "tool_result", data: { toolCallId: "tool-1", output: "AppShell renders the client frame." } },
    {
      kind: "assistant_text",
      data: {
        text:
          "The sidebar is three stacked regions - the workspace rail, the project switcher and the "
          + "chat list - and only the last of them scrolls. Each chat row is a single line: vendor "
          + "icon, title, relative time, status dot. That works until the title is long, at which "
          + "point the title is the cell that gives way and the time and dot stay pinned to the "
          + "right edge.\n\nNext I will tighten the focused scenarios around real store state, so "
          + "the layout is exercised with the shapes it actually has to survive rather than with "
          + "fixtures chosen to fit.",
      },
    },
  ];
}

/**
 * Machinery rows at every tier of the ladder except `error`.
 *
 * **Every phase here was counted in a real corpus** — 496 Claude transcripts and 1,195 Codex
 * rollouts — rather than invented for the shot, which is what makes the two scenarios that use it a
 * fair picture of what a reader meets. In transcript order rather than by level, because that is
 * how they arrive: the bookkeeping is interleaved with the conversation, which is the whole problem.
 *
 * Shared by the default-level and `trace` scenarios so the pair is the *same* transcript twice. Two
 * copies of this list would let the two shots drift and quietly stop being a comparison.
 */
export function machineryTranscript(): SeedTranscriptEvent[] {
  return [
    // debug - the pair this repo's hooks produce on every single turn.
    { kind: "status", data: { phase: "hook_started" } },
    { kind: "status", data: { phase: "hook_response" } },
    // trace - 510 occurrences, and its payload is temp paths and tool-use ids.
    {
      kind: "status",
      data: {
        phase: "task_notification",
        detail:
          "<task-notification>\n<task-id>bfnxjmojj</task-id>\n"
          + "<tool-use-id>toolu_01UwA7EsVJNiHxdUA45aLyPB</tool-use-id>\n"
          + "<output-file>C:\\Users\\you\\AppData\\Local\\Temp\\claude-bfnxjmojj.out</output-file>\n"
          + "</task-notification>",
      },
    },
    // info - 205 occurrences, and the row that prompted all of this.
    { kind: "status", data: { phase: "interrupted", detail: "[Request interrupted by user]" } },
    // trace - 107 occurrences, tags and all.
    {
      kind: "status",
      data: {
        phase: "local_command_stdout",
        detail: "<local-command-stdout>Set model to `claude-opus-5` and saved as your default</local-command-stdout>",
      },
    },
    // info - the name is the event, and it needs no exception list to be drawn.
    { kind: "status", data: { phase: "compact_boundary", detail: "Conversation compacted" } },
    { kind: "status", data: { phase: "away_summary", detail: "The parser fix is ready for review.\nAll focused tests passed." } },
    // debug - five to nine per turn were measured in the recorded SDK fixtures.
    { kind: "status", data: { phase: "thinking_tokens" } },
    // warn - the vendor's reply shape moved under a driver written against an older build.
    {
      kind: "status",
      data: {
        phase: "wire_drift",
        reason: "The vendor changed its reply format. Update the CLI before continuing this conversation.",
        detail: "turn/completed no longer carries `usage`",
      },
    },
    {
      kind: "status",
      data: {
        phase: "structured",
        structured: false,
        reason: "The vendor stopped sending structured events. The terminal view still contains the full conversation",
        detail: "missing control channel",
      },
    },
  ];
}

/**
 * Three rounds, chosen so every state of the round chrome is in one shot.
 *
 * - **A short round.** Prompt, one call, an answer. Its header says how long it took and offers the
 *   fold; there is barely anything behind it, which is the case that proves a quiet header is not
 *   noise.
 * - **A long round with a run of six calls and a failed one among them.** This is the shape the whole
 *   feature exists for: folded it is one line. Two consecutive runs, split by the agent saying
 *   something, so the grouping's boundary rule is visible.
 *
 *   It is also the case that proved the old header wrong. A `Bash` call in it errors, the agent
 *   notices, retries from the right directory and finishes — so the round *ended* `done`, and the
 *   header used to announce "something failed" over it anyway. Its lifecycle edge says `end_turn`
 *   below, its header says `done`, and its nav dot is no longer `destructive`. The failure is still
 *   reported where it is true: on the tool run that contains it.
 * - **A round that ends on a tool call.** No trailing text, so it has no answer to show and falls
 *   back to its summary alone — the case the design chose deliberately over inventing one.
 *
 * Real stamps, an hour apart and with minutes inside each round, because the durations *are* the
 * thing being looked at: `fixedTimestamp(seq)` would make every round read as taking no time.
 */
/**
 * An `mcp_status` roster with every count the strip can carry: one of CADRE's own servers up, one
 * of the machine's down with the vendor's own message, one still starting. The failure text is what
 * codex-cli 0.149.1 really said for a binary that did not exist.
 */
export const MCP_ROSTER_SAMPLE = {
  servers: [
    { name: "weather", status: "connected", origin: "session", tools: 3 },
    {
      name: "perforce",
      status: "failed",
      origin: "vendor",
      error: "MCP client for `perforce` failed to start: MCP startup failed: program not found",
    },
    { name: "openaiDeveloperDocs", status: "pending", origin: "vendor" },
  ],
};

export function roundsTranscriptSample(): SeedTranscriptEvent[] {
  const at = (minutes: number, seconds = 0): string =>
    new Date(Date.UTC(2026, 7, 31, 9, minutes, seconds)).toISOString();
  return [
    { kind: "status", data: { phase: "session started" }, ts: at(0) },

    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Where does the sidebar decide its widths?" }, ts: at(1) },
    { kind: "tool_call", data: { toolCallId: "r1-a", name: "Read", input: { file_path: "packages/client/src/components/AppShell.tsx" } }, ts: at(1, 4) },
    { kind: "tool_result", data: { toolCallId: "r1-a", output: "export function AppShell() {\n  return (\n    <div className=\"flex\">" }, ts: at(1, 9) },
    { kind: "assistant_text", data: { text: "In `AppShell`, and the chat list is the only region that scrolls." }, ts: at(1, 12) },
    // The lifecycle edge that closes the round, which is where its header's `done` comes from. A
    // fixture without one is not wrong — an older archive has none either — but it exercises only
    // the "this build cannot tell" branch, and the whole point of the round header is the other one.
    { kind: "state_update", data: { state: "idle", stopReason: "end_turn" }, ts: at(1, 13) },

    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Good. Run the suite against it and fix whatever it finds." }, ts: at(2) },
    { kind: "tool_call", data: { toolCallId: "r2-a", name: "Bash", input: { command: "pnpm --filter @cadre/client test" } }, ts: at(2, 6) },
    { kind: "tool_result", data: { toolCallId: "r2-a", output: "Test Files  2 failed | 228 passed\n     Tests  6 failed | 3352 passed" }, ts: at(5, 40) },
    { kind: "tool_call", data: { toolCallId: "r2-b", name: "Grep", input: { pattern: "75ch", path: "packages/client/src" } }, ts: at(5, 44) },
    { kind: "tool_result", data: { toolCallId: "r2-b", output: "packages/client/src/components/transcript/parts.tsx:119" }, ts: at(5, 45) },
    { kind: "tool_call", data: { toolCallId: "r2-c", name: "Edit", input: { file_path: "packages/client/src/components/transcript/parts.tsx" } }, ts: at(5, 51) },
    { kind: "tool_result", data: { toolCallId: "r2-c", output: "1 replacement" }, ts: at(5, 52) },
    { kind: "assistant_text", data: { text: "The width fixture pinned `75ch`, which the metrics change made meaningless. Re-running." }, ts: at(5, 55) },
    { kind: "tool_call", data: { toolCallId: "r2-d", name: "Bash", input: { command: "pnpm --filter @cadre/client test" } }, ts: at(6, 2) },
    { kind: "tool_result", data: { toolCallId: "r2-d", output: "ENOENT: no such file or directory, open 'vitest.config.ts'", isError: true }, ts: at(6, 4) },
    { kind: "tool_call", data: { toolCallId: "r2-e", name: "Bash", input: { command: "cd packages/client && pnpm test" } }, ts: at(6, 8) },
    { kind: "tool_result", data: { toolCallId: "r2-e", output: "Test Files  230 passed\n     Tests  3358 passed" }, ts: at(9, 30) },
    {
      kind: "assistant_text",
      data: {
        text:
          "Green — 3,358 passed, nothing failed.\n\nThe fixture was the only thing holding the old "
          + "measure, so nothing else needed touching. Worth knowing for next time: the suite has to "
          + "be run from `packages/client`, because the config it wants is not at the repo root.",
      },
      ts: at(9, 34),
    },
    // `end_turn` over a round that contains a failed `Bash` call, which is the whole argument for
    // reading the outcome off the wire instead of inferring it from the calls. See the header note.
    { kind: "state_update", data: { state: "idle", stopReason: "end_turn" }, ts: at(9, 35) },

    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Now check the Rust side too." }, ts: at(11) },
    { kind: "tool_call", data: { toolCallId: "r3-a", name: "Bash", input: { command: "cargo test --workspace --locked" } }, ts: at(11, 3) },
  ];
}

/**
 * The three words a round can end on, one round each.
 *
 * Its own fixture rather than more rounds bolted onto {@link roundsTranscriptSample}, because that
 * one is about the *chrome* — folds, runs, sticky headers — and this is about a single word on each
 * header. Mixing them would make both shots harder to read for no gain.
 *
 * Every round here carries an errored tool call, and that is the design of the fixture rather than an
 * accident: it is what makes the three headers differ **only** by the lifecycle edge under them. The
 * header used to infer its verdict from those calls and so read the same on all three.
 *
 * - `end_turn` → **done**. The agent hit a failing step, worked round it, finished.
 * - `cancelled` → **cancelled**. Somebody pressed stop mid-run.
 * - `_error` → **failed**. The agent itself reported that it broke.
 */
export function roundOutcomesTranscriptSample(): SeedTranscriptEvent[] {
  const at = (minutes: number, seconds = 0): string =>
    new Date(Date.UTC(2026, 7, 31, 14, minutes, seconds)).toISOString();
  /** One round: a prompt, a call that fails, a reply, and the edge that closes it. */
  const round = (n: number, prompt: string, reply: string, stopReason: string): SeedTranscriptEvent[] => [
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: prompt }, ts: at(n * 4) },
    {
      kind: "tool_call",
      data: { toolCallId: `o${n}-a`, name: "Bash", input: { command: "cargo test --workspace" } },
      ts: at(n * 4, 5),
    },
    {
      kind: "tool_result",
      data: { toolCallId: `o${n}-a`, output: "error: could not compile `cadre-protocol`", isError: true },
      ts: at(n * 4, 41),
    },
    { kind: "assistant_text", data: { text: reply }, ts: at(n * 4 + 1, 12) },
    { kind: "state_update", data: { state: "idle", stopReason }, ts: at(n * 4 + 1, 13) },
  ];
  return [
    { kind: "status", data: { phase: "session started" }, ts: at(0) },
    ...round(1, "Build the workspace.", "The generated file was stale; regenerated and it compiles.", "end_turn"),
    ...round(2, "Now run the whole suite.", "Starting the run — this takes about a minute.", "cancelled"),
    ...round(3, "Try again on the release profile.", "I cannot continue: the toolchain is not installed.", "_error"),
  ];
}

/**
 * A conversation long enough that the transcript's **window** holds rounds back, so the rail
 * indexes more rounds than are mounted.
 *
 * The nav rail is the one control on screen whose whole job is to reach a round that is not there
 * yet, and until this fixture existed no shipping scenario could pose it: the longest transcript in
 * the catalogue was a few hundred pixels, `WINDOW_STEP` is 120 messages, and a conversation that
 * fits is one where every dot can be resolved in the document without mounting anything. A defect
 * in the reveal — the wrong index, an anchor that cannot be satisfied, a jump that never lands —
 * is invisible at that length and only shows at this one.
 *
 * `withLiveLastRound` appends a round that is still **running**: a prompt, a call, a result and a
 * streamed paragraph, with no lifecycle edge after it. That is the state the owner's screenshot
 * shows — a mirrored session mid-turn with the pane's newest round live — and it is the state where
 * the anchor question is hardest, because the round below the click keeps growing while the scroll
 * is being decided.
 */
export function windowedRoundsTranscriptSample(withLiveLastRound = false): SeedTranscriptEvent[] {
  const at = (minutes: number, seconds: number): string =>
    new Date(Date.UTC(2026, 7, 31, 9, minutes % 60, seconds)).toISOString();
  const events: SeedTranscriptEvent[] = [{ kind: "status", data: { phase: "session started" }, ts: at(0, 0) }];
  for (let i = 0; i < 90; i += 1) {
    events.push(
      { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: `Question ${i}.` }, ts: at(i, 0) },
      { kind: "assistant_text", data: { text: `Answer ${i}. `.repeat(40) }, ts: at(i, 30) },
      { kind: "state_update", data: { state: "idle", stopReason: "end_turn" }, ts: at(i, 40) },
    );
  }
  if (!withLiveLastRound) return events;
  events.push(
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Now run the suite and fix whatever it finds." }, ts: at(190, 0) },
    { kind: "tool_call", data: { toolCallId: "live-a", name: "Bash", input: { command: "pnpm test" } }, ts: at(190, 5) },
    { kind: "tool_result", data: { toolCallId: "live-a", output: "3 failed, 3355 passed" }, ts: at(191, 0) },
    { kind: "assistant_text", data: { text: "Reading the failures now. ".repeat(30) }, ts: at(191, 10) },
    { kind: "tool_call", data: { toolCallId: "live-b", name: "Read", input: { file_path: "packages/client/src/board.ts" } }, ts: at(192, 0) },
  );
  return events;
}

/**
 * One round tall enough to scroll, which is the only way to test a sticky header.
 *
 * `position: sticky` on an element that never leaves the viewport is indistinguishable from
 * `static`, so a fixture that fits on screen cannot fail the assertion it exists for. Six rounds
 * each carrying several paragraphs is comfortably past a pane's height at every viewport the suite
 * runs at.
 *
 * The paragraphs are long on purpose and dull on purpose: the *height* is the fixture, and prose that
 * invited reading would make a screenshot of this hard to look at.
 */
export function tallRoundsTranscriptSample(): SeedTranscriptEvent[] {
  const at = (minutes: number, seconds = 0): string =>
    new Date(Date.UTC(2026, 7, 31, 9, minutes, seconds)).toISOString();
  const paragraph = (n: number): string =>
    `Step ${n}. The sidebar is three stacked regions and only the last of them scrolls, which is `
    + `what makes the chat list the one place a long title has to give way. Each row is a single `
    + `line: vendor icon, title, relative time, status dot. That holds until the title is long, at `
    + `which point the title is the cell that yields and the time and the dot stay pinned to the `
    + `right edge of the row.`;
  return [
    { kind: "status", data: { phase: "session started" }, ts: at(0) },
    ...Array.from({ length: 6 }, (_, i) => [
      {
        kind: "user_message" as const,
        data: { userId: "gui-scenario", name: "You", text: `Explain region ${i + 1}.` },
        ts: at(i * 5 + 1),
      },
      {
        kind: "tool_call" as const,
        data: { toolCallId: `t-${i}-a`, name: "Read", input: { file_path: `packages/client/src/region-${i}.tsx` } },
        ts: at(i * 5 + 1, 6),
      },
      {
        kind: "tool_result" as const,
        data: { toolCallId: `t-${i}-a`, output: `region ${i} source, ${100 + i} lines` },
        ts: at(i * 5 + 1, 8),
      },
      {
        kind: "assistant_text" as const,
        data: { text: `${paragraph(i + 1)}\n\n${paragraph(i + 1)}` },
        ts: at(i * 5 + 2, 30),
      },
    ]).flat(),
    /*
      **A last round with enough work in it to push its own header off the screen.**

      This is the fixture for "opening a disclosure does not move the row you clicked", and that
      defect only exists where the viewport is pinned to the **end**: expanding a round in the middle
      of a scrollback inserts content below the header and moves nothing, so a test posed there passes
      whether or not the compensation exists (measured — it did, and proved nothing).

      At the end, the viewport's stick-to-bottom re-pins and carries the header up by however much
      was revealed. Which is why the round needs *height*: the correction has to scroll down by what
      the expansion added, and the six rounds above each reveal a single row — about 25px, less than
      the header itself — so there was never enough new content to hold anything still with. Eight
      calls is comfortably past that.
    */
    {
      kind: "user_message" as const,
      data: { userId: "gui-scenario", name: "You", text: "Now sweep the whole directory." },
      ts: at(31),
    },
    ...Array.from({ length: 8 }, (_, i) => [
      {
        kind: "tool_call" as const,
        data: { toolCallId: `sweep-${i}`, name: "Read", input: { file_path: `packages/client/src/sweep-${i}.tsx` } },
        ts: at(31, i * 2 + 1),
      },
      {
        kind: "tool_result" as const,
        data: { toolCallId: `sweep-${i}`, output: `sweep ${i}: ${40 + i} lines, nothing to change` },
        ts: at(31, i * 2 + 2),
      },
    ]).flat(),
    { kind: "assistant_text" as const, data: { text: paragraph(7) }, ts: at(32, 30) },
    { kind: "state_update" as const, data: { state: "idle", stopReason: "end_turn" }, ts: at(32, 31) },
  ];
}

/**
 * A held @-mention exchange, then the turn that carries it to the agent.
 *
 * The three states worth *looking* at, in one transcript:
 *
 * - a message the agent never received (`mentions` present), which must read as a question waiting
 *   on a person rather than as a turn the model has seen;
 * - the reply, also held, so two held turns in a row do not collapse into one visual block;
 * - the flush, whose `fullText` and `injected` are what put the disclosure on the bubble -- the
 *   bubble itself still showing only what the human typed.
 *
 * `gui-scenario` is the scenario store's own user, so Bea's turn is the one that has to look like
 * somebody else's, and the mention of *her* is the one that resolves to a live name.
 */
export function mentionTranscriptSample(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    {
      kind: "user_message",
      data: {
        userId: "gui-scenario", name: "You", text: "@Bea can you check the staging credentials?",
        mentions: [{ userId: "user-bea", name: "Bea", start: 0, len: 4 }],
      },
    },
    {
      kind: "user_message",
      data: {
        userId: "user-bea", name: "Bea", text: "@You rotated them an hour ago, they are in 1Password.",
        mentions: [{ userId: "gui-scenario", name: "You", start: 0, len: 4 }],
      },
    },
    {
      // The flush. `text` is what was typed; `fullText` is what the model received, and `injected`
      // is what the difference was -- exactly the split the vendor CLIs' own injections use.
      kind: "user_message",
      data: {
        userId: "gui-scenario", name: "You", text: "Right - deploy to staging with the new creds.",
        fullText:
          "<human-side-conversation>\nThese messages were exchanged between the people in this "
          + "conversation and were not addressed to you. They are context only — act on the "
          + "message that follows, not on these.\nYou -> @Bea: can you check the staging "
          + "credentials?\nBea -> @You: rotated them an hour ago, they are in 1Password."
          + "\n</human-side-conversation>\nRight - deploy to staging with the new creds.",
        injected: [{ kind: "human_side_conversation", chars: 300 }],
      },
    },
    {
      kind: "assistant_text",
      data: { text: "Deploying to staging with the rotated credentials from 1Password." },
    },
  ];
}

/**
 * Every surface a file path can reach a reader through, in one conversation.
 *
 * The session's cwd is `C:/work/cadre` (see `seedActiveTranscript`), so the relative paths here are
 * *inside* the project and the `C:/Temp/...` one is not — which is the pair the "outside" mark
 * exists to distinguish, and the reason both are in the same shot.
 *
 * Deliberately covers the false-positive cases too. If `and/or`, `relay.example.com` or the bare
 * word `design` ever draws an underline, this scenario is where it shows.
 */
export function filePathTranscriptSample(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    {
      kind: "user_message",
      data: {
        userId: "gui-scenario",
        name: "You",
        text: "Have a look at packages/client/src/sample.ts and tell me where the guard went.",
      },
    },
    { kind: "tool_call", data: { toolCallId: "f1", name: "Read", input: { file_path: "packages/client/src/sample.ts" } } },
    { kind: "tool_result", data: { toolCallId: "f1", output: "     1\timport { useMemo } from \"react\";" } },
    { kind: "tool_call", data: { toolCallId: "f2", name: "Grep", input: { pattern: "openFileEditor" } } },
    {
      kind: "tool_result",
      data: {
        toolCallId: "f2",
        output:
          "packages/client/src/workbench/services.ts:889:export async function openFileEditor(\n"
          + "packages/client/src/components/PreviewEmpty.tsx:99:    const { openFileEditor } = await import(",
      },
    },
    {
      kind: "assistant_text",
      data: {
        text:
          "The guard is in `packages/client/src/sample.ts:42`, and the helper it calls lives in "
          + "packages/client/src/workbench/services.ts:889. I wrote the run up to "
          + "C:/Temp/cadre-scratch/report.md, which is outside the project.\n\n"
          + "Nothing else changed — the relay at relay.example.com is untouched, and the read/write "
          + "split in the design is as it was.",
      },
    },
    { kind: "tool_call", data: { toolCallId: "f3", name: "Edit", input: { file_path: "C:/Temp/cadre-scratch/report.md" } } },
    { kind: "tool_result", data: { toolCallId: "f3", output: "Updated 1 file" } },
    /*
      The paths that are *not* files, in the two largest families the harvest turned up — an HTTP
      route, and a worktree directory that existed when it was written and a merge removed it. Both
      are written exactly like the paths above, and neither may draw an underline: what decides is
      the fixture filesystem the scenario installs, not what the words look like. `PreviewEmpty.tsx`
      in the grep output above is the third state in one shot — a real file the fixture does not
      hold, so it reads as prose even though its sibling on the line before it is a link.
    */
    {
      kind: "assistant_text",
      data: {
        text:
          "Unrelated, for comparison: the route is POST /auth/verify and it is handled at "
          + "services/api/internal/server. The old checkout was at "
          + "/work/cadre/.claude/worktrees/gone, which no longer exists. Version v0.2.19 ships "
          + "console.log daemon.info .ts .",
      },
    },
  ];
}

/**
 * The three ways a Chinese reply on a Windows machine used to draw its links wrong (#1374, #1375,
 * #1378), in the words the reporter's own sessions used.
 *
 * - a **bold address followed by Chinese**, which used to link `http://127.0.0.1:56885/**，方向键走，F3`;
 * - an **image by Windows path** with a `\.tools` directory, which markdown read as `.tools` and so
 *   looked for at a path that does not exist;
 * - **file paths in Chinese prose**, with no space either side, which never became links at all;
 * - and one image that really is **missing**, so the tile says where it looked.
 *
 * Every path is under {@link EDITOR_CWD}, which is the session's cwd in both scenarios that use this.
 */
// Spelled out rather than built from `EDITOR_CWD`, which is declared further down this module.
export const CJK_LINK_IMAGE_PATH = "C:/work/cadre/.tools/archive/viewer-now3.png";
export const CJK_LINK_GIF_PATH = "C:/work/cadre/games/rust-town/art/walk_loop.gif";
export const CJK_LINK_DOC_PATH = "C:/work/cadre/games/rust-town/README.md";

export function cjkLinkTranscriptSample(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    {
      kind: "user_message",
      data: { userId: "gui-scenario", name: "You", text: "锈镇的试玩版好了吗？" },
    },
    {
      kind: "assistant_text",
      data: {
        text:
          "试玩版已经启动，打开 **http://127.0.0.1:56885/**，方向键走，F3 打开调速滑条。\n\n"
          + "![抽帧工具实测](C:\\work\\cadre\\.tools\\archive\\viewer-now3.png)\n\n"
          + "走路循环在games\\rust-town\\art\\walk_loop.gif里，说明见games/rust-town/README.md。\n\n"
          + "旧的截图已经删掉了：\n\n"
          + "![旧截图](C:\\work\\cadre\\.tools\\archive\\old-shot.png)",
      },
    },
  ];
}

/** A script the agent wrote, for the "run it?" confirmation of #1378's toolbar. */
export const FILE_ACTIONS_SCRIPT_PATH = "C:/work/cadre/games/rust-town/run_demo.bat";

/**
 * A reply naming an artifact, its notes and the script that builds it — the three kinds of file the
 * floating toolbar treats differently (#1378, #1379, #1386): an image (a tile with its own toolbar),
 * a document (opens without asking) and a script (opening it runs it, so it asks).
 */
export function fileActionsTranscriptSample(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    {
      kind: "user_message",
      data: { userId: "gui-scenario", name: "You", text: "Where did the walk cycle end up?" },
    },
    {
      kind: "assistant_text",
      data: {
        text:
          "The walk cycle is in games/rust-town/art/walk_loop.gif, and the notes are in "
          + "games/rust-town/README.md.\n\n"
          + "![walk cycle](C:\\work\\cadre\\.tools\\archive\\viewer-now3.png)\n\n"
          + "To rebuild it, run games/rust-town/run_demo.bat.",
      },
    },
  ];
}

/**
 * A mention of somebody this client cannot resolve, beside one it can.
 *
 * The two non-`linked` states, which are the ones a reader has to be able to tell apart: `departed`
 * is this relay's namespace with nobody by that id, and `foreign` was minted on a **different**
 * relay whose user ids mean nothing here. Both fall back to the snapshot name and both stay
 * clickable -- the profile is the only surface with room to say which is which.
 */
export function foreignMentionTranscriptSample(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    {
      kind: "user_message",
      data: {
        userId: "gui-scenario", name: "You",
        text: "@Bea and @Dev Ops and @Someone Else - who owns the deploy key?",
        mentions: [
          // Resolvable: in the scenario's directory.
          { userId: "user-bea", name: "Bea", start: 0, len: 4 },
          // Departed: this relay, no such user any more.
          { userId: "user-gone", name: "Dev Ops", start: 9, len: 8 },
          // Foreign: another relay's namespace entirely.
          {
            userId: "user-elsewhere", name: "Someone Else", start: 22, len: 13,
            relayUrl: "https://other-relay.example",
          },
        ],
      },
    },
  ];
}

/**
 * Two people and an agent in one session.
 *
 * `gui-scenario` is the reader (the scenario store's own user), so their turns are the ones that
 * must come back on the right; Bea is another collaborator and has to be visibly neither the
 * reader nor the agent. This is the case a chat layout is most likely to get wrong and least
 * likely to be noticed getting wrong, which is why it has a scenario of its own.
 */
export function multiHumanTranscriptSample(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    { kind: "user_message", data: { userId: "gui-scenario", name: "Ada", text: "Why is the relay dropping frames after a reconnect?" } },
    {
      kind: "assistant_text",
      data: {
        text:
          "The resume path replays from the last acknowledged sequence, but the acknowledgement is "
          + "written before the frame is flushed, so anything still in the socket's buffer at the "
          + "moment the connection drops is counted as delivered and never resent.",
      },
    },
    { kind: "user_message", data: { userId: "user-bea", name: "Bea", text: "That matches what I saw on the laptop yesterday." } },
    { kind: "user_message", data: { userId: "user-bea", name: "Bea", text: "Can you show the ack write?" } },
    { kind: "tool_call", data: { toolCallId: "tool-ack", name: "Read", input: { file_path: "packages/relay/src/forward.ts", start_line: 88, end_line: 120 } } },
    // The trailing path is one unbroken token, longer than the block is wide: the redesign moved
    // `break-words` off the viewport and onto the parts, and this is what catches a part that
    // forgot it. Kept under the 200-character disclosure threshold so it renders inline, where it
    // can actually overflow, rather than folding into a collapsed payload.
    { kind: "tool_result", data: { toolCallId: "tool-ack", output: "forward.ts:104 markDelivered(seq) runs before socket.write() resolves - see packages/relay/src/forward/deliveryWindow/markDeliveredBeforeFlush.integration.test.ts" } },
    // Short on purpose: under the disclosure threshold, so the shot shows that `status.detail`
    // really does reach the screen rather than showing a collapsed summary that could be hiding
    // nothing at all. Not a *thinking* status any more - those are gathered below, and one of them
    // would prove nothing about the inline path.
    { kind: "status", data: { phase: "compacting", detail: "Dropped 12 tool results from the middle of the turn; the reasoning above is unchanged." } },
    // Three in a row, which is what a real turn looks like and what the collapsed block exists for:
    // the shot has to show one quiet row here, not three status lines between two turns.
    { kind: "status", data: { phase: "thinking", detail: "Two fixes: ack after the flush callback, or keep a pending window and re-send on resume." } },
    { kind: "status", data: { phase: "thinking", detail: "Acking after the flush is smaller, but it still loses anything the socket accepted and never wrote." } },
    { kind: "status", data: { phase: "thinking", detail: "So the pending window is the honest one: hold the frame until the peer says it has it." } },
    // **A real name on the wire, which the app does not show for the reader.** The reader's own turns
    // are labelled now that the side no longer says whose they are — and the label is "You", decided by
    // `humanSpeaker` from whose turn it is rather than read off this name. Sending `Ada` here is
    // deliberate: it is what the turn actually carries, and it is what `e2e/scenarios.spec.ts` watches
    // come back, so a label that reverted to the sent name shows up as a changed speaker set.
    { kind: "user_message", data: { userId: "gui-scenario", name: "Ada", text: "Take the second one." } },
    { kind: "assistant_text", data: { text: "Moving the acknowledgement behind a pending window, then." } },
  ];
}

/**
 * A transcript whose agent turns are real markdown.
 *
 * Every construct the chat surface has to draw, in one screenshot's worth of conversation:
 * headings, inline code, a fenced block, both kinds of list, a table, a link and a block quote -
 * plus a turn carrying embedded HTML, which must appear as literal text rather than as markup or
 * as nothing at all.
 *
 * The human turns are here for the other half of the decision: the second one opens a fence it
 * never closes, and is now drawn as markdown from the start (#1078 removed the clamp). It used to
 * be the case that made a markdown-rendered *preview* impossible — the preview had to stay plain
 * text, because a cut at 240 characters lands inside the fence and the code block swallows the rest
 * of the prompt. With the cut gone there is no half-parsed form to avoid, and the turn renders
 * exactly as the expanded one always did. What the fixture pins now is that an unterminated fence
 * in a *human* turn is parsed rather than escaped, in the bubble's own prose colours.
 */
export function markdownTranscriptSample(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    {
      kind: "user_message",
      data: { userId: "gui-scenario", name: "You", text: "Why is `forward.ts` dropping frames?" },
    },
    {
      kind: "assistant_text",
      data: {
        text:
          "## What I found\n\n"
          + "`forward.ts` acknowledges a frame *before* the flush callback runs, so:\n\n"
          + "1. the sender believes the frame landed\n"
          + "2. nothing retries it\n\n"
          + "```ts\n"
          + "socket.write(frame);\n"
          + "ack(frame.seq); // <- too early: write() has not flushed\n"
          + "```\n\n"
          + "### Options\n\n"
          + "| option | cost | risk |\n"
          + "| --- | --- | --- |\n"
          + "| ack in the flush callback | one extra tick | none |\n"
          + "| pending window + resend | bookkeeping | duplicate frames |\n\n"
          + "> Either way the ack has to stop being a lie.\n\n"
          + "See [the relay notes](https://example.test/relay) for the wire ordering rules.",
      },
    },
    {
      kind: "assistant_text",
      data: { text: "The daemon's own log line is emitted as <b>markup</b>, which is worth knowing about." },
    },
    /**
     * Every link shape the renderer has to answer for, in one turn, because they are answered by
     * one component and the differences between them are exactly where it can go wrong: a
     * reference link and an inline link reach `Link` identically, an autolink is its own label, a
     * label that *names another destination* is the phishing case, and the last three are targets
     * this app will not open at all and must not leave an `href` in the DOM for.
     */
    {
      kind: "assistant_text",
      data: {
        text:
          "Further reading, and a couple of things I could not link:\n\n"
          + "- [the wire format][wire] (a reference link)\n"
          + "- https://example.test/autolink\n"
          + "- [https://example.test/relay](https://relay-notes.test/relay) - the label is not where this goes\n"
          + "- [run this](javascript:alert(1)), [the local notes](./notes.md), [further up](#what-i-found)\n\n"
          + "[wire]: https://example.test/wire",
      },
    },
    {
      kind: "user_message",
      data: {
        userId: "gui-scenario",
        name: "You",
        text:
          "Take the second one. For reference here is the query I was running when it happened, "
          + "which opens a fence it never closes:\n\n"
          + "```sql\nSELECT session_id, seq, ts, kind, length(payload) AS bytes\n"
          + "FROM session_events\nWHERE session_id = $1 AND seq BETWEEN $2 AND $3\n"
          + "ORDER BY seq ASC",
      },
    },
  ];
}

/** One line of shell far wider than any turn, so a chat fence has to scroll it rather than wrap it. */
const LONG_COMMAND =
  "CADRE_TEST_BINARY=$(pwd)/crates/target/debug/cadre pnpm --filter @cadre/client exec playwright test e2e/inline-code-chip.spec.ts --reporter=line --workers=1";

/**
 * Inline `code` in every context the chat renders it in (#1025): running prose, a heading, list
 * items, a link label, a table cell, a blockquote, and the reader's own filled bubble - plus fences
 * in both turns, one of them a single line far wider than the turn, which must scroll inside the
 * block and never widen the transcript.
 */
export function inlineCodeTranscriptSample(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    {
      kind: "user_message",
      data: { userId: "gui-scenario", name: "You", text: "Can you run `pnpm test`?\n\n```\n" + LONG_COMMAND + " --retries=0 --max-failures=1 --forbid-only\n```" },
    },
    {
      kind: "assistant_text",
      data: {
        text:
          "Run `pnpm test` in `packages/client` and the `Markdown` suite fails on `inline code` alignment.\n\n"
          + "### Fixing `Markdown.tsx`\n\n"
          + "- the chip reads `bg-background`, which is the page itself\n"
          + "- `vertical-align` must stay `baseline` so lines do not jump\n"
          + "- and a fence nested in a list item still scrolls inside itself:\n\n"
          + "  ```\n  " + LONG_COMMAND + " && " + LONG_COMMAND + "\n  ```\n\n"
          + "See [the `prose` docs](https://example.test/prose) for the defaults it inherits.\n\n"
          + "| file | token |\n| --- | --- |\n| `Markdown.tsx` | `--muted` |\n\n"
          + "> Quoted: `codeSurface` decides the fill.\n\n"
          + "```ts\nconst codeSurface = compact ? \"bg-background\" : \"bg-muted\";\n```\n\n"
          + "```\n" + LONG_COMMAND + " && " + LONG_COMMAND + "\n```",
      },
    },
  ];
}

/** The cwd every editor scenario seeds its session with. */
export const EDITOR_CWD = "C:/work/cadre";
/** The file the editor scenarios open, absolute and under EDITOR_CWD. */
export const EDITOR_FILE_PATH = `${EDITOR_CWD}/packages/client/src/sample.ts`;

/**
 * Deliberately dense in TextMate scopes: a block comment, a line comment, string
 * literals, numbers, `const`/`export`/`interface` keywords, a type annotation and
 * a template literal. If a screenshot of this renders in one uniform colour, the
 * grammars did not register (design doc 3.3).
 */
export const EDITOR_FILE_SOURCE = `/**
 * Sample module used by the GUI editor scenarios.
 */
import { readFile } from "node:fs/promises";

export interface Budget {
  label: string;
  ceilingBytes: number;
  enabled: boolean;
}

const DEFAULT_CEILING = 2_000_000;

// Reads a manifest and folds it into one budget per entry.
export async function loadBudgets(path: string): Promise<Budget[]> {
  const raw = await readFile(path, "utf8");
  const parsed = JSON.parse(raw) as Record<string, number>;
  return Object.entries(parsed).map(([label, ceilingBytes]) => ({
    label,
    ceilingBytes: ceilingBytes ?? DEFAULT_CEILING,
    enabled: ceilingBytes > 0,
  }));
}

export function describe(budget: Budget): string {
  return \`\${budget.label}: \${budget.ceilingBytes} bytes\`;
}
`;

/** The markdown file the `.md` editor scenarios open, absolute and under EDITOR_CWD. */
export const EDITOR_MARKDOWN_PATH = `${EDITOR_CWD}/docs/BUDGETS.md`;
/**
 * A PNG the fixture document points at **relatively**, so the pane's own image wiring is under
 * test rather than a scenario-supplied loader: the resolution is the renderer's, the read goes
 * through the `cadre://` provider, and a text-only filesystem seam would fail it with `EILSEQ`.
 */
export const EDITOR_MARKDOWN_IMAGE_PATH = `${EDITOR_CWD}/docs/img/budget.png`;

/**
 * Every construct the renderer has to style, in a document short enough to fit one screenshot:
 * two heading levels, prose with inline code and a link, an ordered and an unordered list, a
 * fenced block, a GFM table, a blockquote and a rule.
 *
 * The `<aside>` at the end is not decoration either. It is the assertion that embedded HTML is
 * shown as text rather than rendered - if a screenshot of this ever shows a styled aside, or shows
 * nothing where the tag was, `rehype-raw` has been added or the HTML is being dropped silently.
 */
export const EDITOR_MARKDOWN_SOURCE = `# Bundle budgets

The client ships a **hard ceiling** on \`dist/\`, checked by
[the budget script](https://example.test/bundle-budget). Raising it is a visible edit
with a reason attached.

## What is measured

1. the total size of every emitted file
2. the largest single chunk

- \`total\` guards the download
- \`largestChunk\` guards a single parse

| budget | ceiling | today |
| --- | ---: | ---: |
| total | 15.5 MiB | 14.88 MiB |
| largest chunk | 4.0 MiB | 2.64 MiB |

\`\`\`js
const BUDGET = { totalMiB: 15.5, largestChunkMiB: 4.0 };
\`\`\`

> A one-off measurement tells you where you are; only a ceiling tells you when you
> have moved.

---

<aside>Raw HTML is shown, never rendered.</aside>

![the budget bands](./img/budget.png)

## Why a ceiling and not a graph

A graph of the bundle over time is a thing to look at. A ceiling is a thing that
fails. Only the second one changes what gets merged, which is the entire point of
measuring: a number nobody is accountable to is a number nobody reads.

### What raising it should cost

Raising the ceiling is normal - a feature can genuinely need the bytes. What it
must never be is *quiet*. The edit is visible in the diff, it carries the split
per feature, and the reviewer gets to disagree with the trade rather than
discover it a release later.

1. measure the built output, not an estimate
2. write down which feature spent which bytes
3. raise the number in the same commit that spends them

- KaTeX is fonts, and fonts are on-demand assets rather than parse cost
- highlighting reuses a graph the editor already ships, so it is nearly free
- an image decoder would be neither, which is why there is not one

> The budget is a conversation with the next person to add something, held in
> advance and in writing.

\`\`\`json
{
  "totalMiB": 16.0,
  "largestChunkMiB": 4.0
}
\`\`\`

The last paragraph exists so that the document is taller than any pane that shows
it, which is what makes scroll position a thing worth synchronising at all.
`;

/**
 * The document that exercises the *content* half of markdown parity: KaTeX maths, a fence with a
 * language whose grammar has to load, a local image resolved against the document's own URI, and a
 * remote one that must stay behind a click.
 *
 * Every one of those four is a claim a screenshot can falsify. Unstyled `mtk*` spans, a formula
 * left as TeX source, a `[image: …]` chip where a diagram should be and an image that loaded
 * without being asked all look like this document rendering correctly until you look at it.
 */
export const MARKDOWN_DOCUMENT_URI = "cadre://machine-studio/c:/work/cadre/docs/TOKENS.md";

export const MARKDOWN_DOCUMENT_SOURCE = `# Token budgets

The scheduler spends its budget on the *largest* remaining span, so the cost of a
plan is $\\sum_{i=1}^{n} w_i \\cdot c_i$ where $w_i$ is the weight of span $i$.

$$
\\text{cost}(P) = \\max_{s \\in P} \\frac{w_s}{1 + e^{-\\lambda t_s}}
$$

## Picking the next span

\`\`\`ts
export function nextSpan(spans: readonly Span[], budget: number): Span | undefined {
  // A span is affordable when its weight fits what is left of the budget.
  const affordable = spans.filter((span) => span.weight <= budget);
  return affordable.sort((a, b) => b.weight - a.weight)[0];
}
\`\`\`

![the scheduler loop](./img/scheduler.svg)

A swatch read straight off disk: ![palette](./img/palette.png)

And one this app will not fetch on its own:
![a remote diagram](https://diagrams.example.test/scheduler.png)

> The budget is not a suggestion; it is the only thing that makes the plan finite.
`;

/**
 * The two images the document points at, as the bytes a filesystem read would return.
 *
 * Keyed by the **resolved** URI, so the scenario's loader is a lookup and the resolution it is
 * checking is the renderer's own.
 */
export const MARKDOWN_DOCUMENT_IMAGES: Readonly<Record<string, string>> = {
  "cadre://machine-studio/c:/work/cadre/docs/img/scheduler.svg": `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="96" viewBox="0 0 360 96">
  <rect x="1" y="1" width="358" height="94" rx="8" fill="#eef2ff" stroke="#6366f1"/>
  <rect x="20" y="28" width="90" height="40" rx="6" fill="#ffffff" stroke="#6366f1"/>
  <text x="65" y="53" font-family="sans-serif" font-size="13" text-anchor="middle" fill="#312e81">collect</text>
  <rect x="135" y="28" width="90" height="40" rx="6" fill="#ffffff" stroke="#6366f1"/>
  <text x="180" y="53" font-family="sans-serif" font-size="13" text-anchor="middle" fill="#312e81">rank</text>
  <rect x="250" y="28" width="90" height="40" rx="6" fill="#ffffff" stroke="#6366f1"/>
  <text x="295" y="53" font-family="sans-serif" font-size="13" text-anchor="middle" fill="#312e81">spend</text>
  <path d="M110 48h25M225 48h25" stroke="#6366f1" stroke-width="2" marker-end="url(#a)"/>
  <defs><marker id="a" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0l6 3-6 3z" fill="#6366f1"/></marker></defs>
</svg>`,
};

/**
 * A 48x48 four-band PNG, base64.
 *
 * Binary on purpose: the SVG above proves the *resolution*, and this proves that what reaches the
 * `<img>` is bytes turned into a `data:` URL rather than text handed straight through - the one
 * part of the local path a text file cannot exercise. Flat bands so it deflates to 140 bytes;
 * large enough that a screenshot shows whether it painted.
 */
export const MARKDOWN_DOCUMENT_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAIAAADYYG7QAAAAU0lEQVR42u3OoQ3AIBAAQDymY7EHCXt0DAx7dKcaBJ4Z" +
  "3r245Aa40sdOpQgJCQkJCQVDf5upCAkJCQkJRUPP96YiJCQkJCQUDZ1VUxESEhISEgq6l+F6kxzOK1AAAAAASUVORK5C" +
  "YII=";

/**
 * An in-memory FileSystem keyed by absolute path, so a scenario can open a file
 * panel without a daemon or a Tauri host. Writes are kept so an edited buffer
 * still saves.
 */
export function memoryFileSystem(
  files: Record<string, string>,
  /**
   * Files whose bytes are not text. Kept separate rather than encoded into `files`, because the
   * point of having them is that `readFile` **refuses** them exactly as the daemon seam does - a
   * fixture where a PNG reads back as a string would let a broken binary path pass.
   */
  binary: Record<string, Uint8Array> = {},
): FileSystem {
  const contents = new Map(Object.entries(files));
  const bytes = new Map(Object.entries(binary));
  const encoder = new TextEncoder();
  return {
    async readDir(dir) {
      // Immediate children only, with the intermediate directories synthesized,
      // because FileSystem.readDir is documented lazy and not recursive.
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      const children = new Map<string, DirEntry>();
      for (const path of [...contents.keys(), ...bytes.keys()]) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        const slash = rest.indexOf("/");
        const name = slash === -1 ? rest : rest.slice(0, slash);
        children.set(name, { name, path: prefix + name, isDir: slash !== -1 });
      }
      return [...children.values()];
    },
    async readFile(path) {
      const found = contents.get(path);
      if (found === undefined) {
        if (bytes.has(path)) {
          throw new Error(`EILSEQ: '${path}' is not valid UTF-8 and this filesystem is text-only`);
        }
        throw new Error(`ENOENT: ${path}`);
      }
      return found;
    },
    async readFileBytes(path) {
      const raw = bytes.get(path);
      if (raw) return raw;
      const found = contents.get(path);
      if (found === undefined) throw new Error(`ENOENT: ${path}`);
      return encoder.encode(found);
    },
    async writeFile(path, next) { contents.set(path, next); },
    async stat(path) {
      const raw = bytes.get(path);
      if (raw) {
        return { size: raw.byteLength, isDir: false, mtime: 1_760_000_000_000, ctime: 1_760_000_000_000 };
      }
      const found = contents.get(path);
      if (found !== undefined) {
        return { size: found.length, isDir: false, mtime: 1_760_000_000_000, ctime: 1_760_000_000_000 };
      }
      // Directories are implied by path prefixes here, and the workspace root is
      // one of them: without this the Explorer stats its own root, gets ENOENT,
      // and paints the folder as unresolvable.
      const prefix = path.endsWith("/") ? path : `${path}/`;
      for (const key of [...contents.keys(), ...bytes.keys()]) {
        if (key.startsWith(prefix)) {
          return { size: 0, isDir: true, mtime: 1_760_000_000_000, ctime: 1_760_000_000_000 };
        }
      }
      throw new Error(`ENOENT: ${path}`);
    },
    // The mutating half of the seam. Enough for the Explorer's create/rename/
    // delete to succeed against a scenario fixture; no directory bookkeeping,
    // because directories here are implied by path prefixes.
    async mkdir(path) {
      contents.set(`${path}/.keep`, "");
    },
    async delete(path, opts) {
      if (contents.delete(path)) return;
      const prefix = `${path}/`;
      for (const key of [...contents.keys()]) {
        if (!key.startsWith(prefix)) continue;
        if (!opts.recursive) throw new Error(`ENOTEMPTY: directory not empty, rmdir '${path}'`);
        contents.delete(key);
      }
    },
    async rename(from, to, opts) {
      if (!opts.overwrite && contents.has(to)) {
        throw new Error(`EEXIST: file already exists, rename '${from}' -> '${to}'`);
      }
      const found = contents.get(from);
      if (found === undefined) throw new Error(`ENOENT: ${from}`);
      contents.delete(from);
      contents.set(to, found);
    },
  };
}

export function permissionRequestEvent(requestId: string, tool: string): SeedTranscriptEvent {
  return {
    kind: "permission_request",
    data: {
      requestId,
      tool,
      details: { command: "pnpm --filter @cadre/client test" },
    },
  };
}

/**
 * One `agent_question` as the Claude adapter emits it — the measured shape, both kinds.
 *
 * Two questions rather than one because `multi_select` is the half most likely to render wrongly
 * and the half a screenshot has to show, and because a card with several questions is where the
 * layout has to hold up.
 */
export function agentQuestionEvent(requestId: string): SeedTranscriptEvent {
  return {
    kind: "agent_question",
    data: {
      requestId,
      vendorTool: "AskUserQuestion",
      allowNotes: true,
      questions: [
        {
          id: "q0",
          prompt: "Which auth method should we use?",
          header: "Auth method",
          kind: "select",
          allowOther: true,
          options: [
            { id: "q0o0", label: "OAuth", description: "Delegated authorization via a provider." },
            { id: "q0o1", label: "JWT", description: "Self-issued signed tokens." },
          ],
        },
        {
          id: "q1",
          prompt: "Which features should be enabled?",
          header: "Features",
          kind: "multi_select",
          allowOther: true,
          options: [
            { id: "q1o0", label: "SSO", description: "Single sign-on." },
            { id: "q1o1", label: "MFA", description: "A second factor at login." },
            { id: "q1o2", label: "SCIM", description: "Automated provisioning." },
          ],
        },
      ],
    },
  };
}

/* ── chat images (#1026) ───────────────────────────────────────────────────────────────────── */

/** A landscape bar chart, as SVG: the "file the agent wrote" of the chat-image scenarios. */
const CHAT_IMAGE_CHART_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
<rect width="640" height="360" fill="#f7f4ee"/>
<g fill="#2f6f8f"><rect x="70" y="200" width="60" height="120"/><rect x="170" y="140" width="60" height="180"/><rect x="270" y="90" width="60" height="230"/><rect x="370" y="170" width="60" height="150"/><rect x="470" y="60" width="60" height="260"/></g>
<path d="M50 320H600M50 40V320" stroke="#333" stroke-width="3"/>
<text x="320" y="32" font-family="sans-serif" font-size="22" text-anchor="middle" fill="#333">Frames delivered per second</text>
</svg>`;

/** A square sprite, as SVG: stands in for a Codex `image_generation` result. */
const CHAT_IMAGE_SPRITE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7b4ae2"/><stop offset="1" stop-color="#e25a8b"/></linearGradient></defs>
<rect width="512" height="512" fill="url(#g)"/>
<circle cx="256" cy="220" r="120" fill="#ffd166"/><circle cx="215" cy="200" r="16" fill="#222"/><circle cx="297" cy="200" r="16" fill="#222"/>
<path d="M200 262q56 50 112 0" stroke="#222" stroke-width="12" fill="none" stroke-linecap="round"/>
<rect x="176" y="350" width="160" height="110" rx="24" fill="#06d6a0"/>
</svg>`;

/** A portrait screenshot, as SVG: the image the person attached. */
const CHAT_IMAGE_ATTACHMENT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="390" height="640" viewBox="0 0 390 640">
<rect width="390" height="640" rx="28" fill="#1f2430"/><rect x="20" y="70" width="350" height="44" rx="10" fill="#394056"/>
<rect x="20" y="140" width="220" height="30" rx="8" fill="#e25a5a"/><rect x="20" y="190" width="350" height="300" rx="12" fill="#2b3142"/>
<text x="195" y="44" font-family="sans-serif" font-size="20" text-anchor="middle" fill="#cfd6e6">Relay status</text>
<text x="30" y="161" font-family="sans-serif" font-size="16" fill="#fff">frame 1 dropped</text>
</svg>`;

export const CHAT_IMAGE_CHART_PATH = `${EDITOR_CWD}/docs/img/frames.svg`;
export const CHAT_IMAGE_SPRITE_PATH = "C:/Users/me/.codex/generated_images/s1/ig_sprite.svg";
export const CHAT_IMAGE_ATTACHMENT_PATH = `${EDITOR_CWD}/.cadre/attachments/relay-status.svg`;
/** A path the viewer's role may not read: the scenario's filesystem refuses it with `EACCES`. */
export const CHAT_IMAGE_DENIED_PATH = "C:/Users/someone/Pictures/private.png";

/** The chat-image fixtures, as the memory filesystem takes them. */
export function chatImageFiles(): Record<string, string> {
  return {
    [CHAT_IMAGE_CHART_PATH]: CHAT_IMAGE_CHART_SVG,
    [CHAT_IMAGE_SPRITE_PATH]: CHAT_IMAGE_SPRITE_SVG,
    [CHAT_IMAGE_ATTACHMENT_PATH]: CHAT_IMAGE_ATTACHMENT_SVG,
  };
}

/**
 * A round that produced images three ways — a `Write`, a Codex-style generation, and an image block
 * in a tool result — with a markdown image in the answer, one that is refused, and an attachment.
 */
export function chatImagesTranscript(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    {
      kind: "user_message",
      data: {
        userId: "gui-scenario",
        name: "You",
        text: `The relay drops the first frame - here is what I see. Chart it and make a mascot for the README.\n\n${CHAT_IMAGE_ATTACHMENT_PATH}`,
      },
    },
    { kind: "tool_call", data: { toolCallId: "toolu_shot", name: "mcp__playwright__browser_take_screenshot", input: {} } },
    {
      kind: "tool_result",
      data: {
        toolCallId: "toolu_shot",
        output: JSON.stringify([
          { type: "text", text: "Took a screenshot of the status page." },
          { type: "image", source: { type: "base64", media_type: "image/png", data: MARKDOWN_DOCUMENT_PNG_B64 } },
        ]),
      },
    },
    { kind: "tool_call", data: { toolCallId: "toolu_write", name: "Write", input: { file_path: CHAT_IMAGE_CHART_PATH, content: "<svg …>" } } },
    { kind: "tool_result", data: { toolCallId: "toolu_write", output: `File created successfully at: ${CHAT_IMAGE_CHART_PATH}` } },
    { kind: "tool_call", data: { toolCallId: "ig_sprite", name: "image_generation", input: { prompt: "A friendly relay mascot, flat colours" } } },
    { kind: "tool_result", data: { toolCallId: "ig_sprite", output: CHAT_IMAGE_SPRITE_PATH } },
    {
      kind: "assistant_text",
      data: {
        text:
          "The chart shows the dip on the first second:\n\n"
          + "![Frames delivered per second](docs/img/frames.svg)\n\n"
          + `The mascot is saved beside the other generations. The reference picture you mentioned is not readable from this session:\n\n![private reference](${CHAT_IMAGE_DENIED_PATH})`,
      },
    },
  ];
}

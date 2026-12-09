import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { lifecycleKnown, sessionActivity } from "./activity.js";

const SESSION = "s-1";

function evt(
  seq: number,
  kind: SessionEventMsg["event"]["kind"],
  data: unknown,
  ts = `2026-08-21T10:00:${String(seq).padStart(2, "0")}Z`,
): SessionEventMsg {
  return { type: "session.event", sessionId: SESSION, seq, ts, event: { kind, data } };
}

const running = (seq: number) => evt(seq, "state_update", { state: "running" });
const idle = (seq: number) => evt(seq, "state_update", { state: "idle", stopReason: "end_turn" });
const call = (seq: number, id: string, name: string, input: unknown) =>
  evt(seq, "tool_call", { toolCallId: id, name, input });
const result = (seq: number, id: string) => evt(seq, "tool_result", { toolCallId: id, output: "ok" });

describe("Codex wrapped tool activity", () => {
  it("shows a file edit and command instead of running exec", () => {
    expect(sessionActivity([running(1), call(2, "t", "exec", 'await tools.apply_patch("*** Update File: src/a.ts")')])).toMatchObject({ verb: "editing", target: "a.ts", toolCallId: "t" });
    expect(sessionActivity([running(1), call(2, "t", "functions.exec", 'await tools.exec_command({cmd: "pnpm test"})')])).toMatchObject({ verb: "running", target: "pnpm" });
    expect(sessionActivity([running(1), call(2, "t", "exec", { input: 'await tools.apply_patch("*** Update File: src/a.ts")' })])).toMatchObject({ verb: "editing", target: "a.ts" });
  });
  it("describes a provider MCP call consistently inside and outside a wrapper", () => {
    const direct = sessionActivity([running(1), call(2, "t", "mcp__weather__forecast", {})]);
    const wrapped = sessionActivity([running(1), call(2, "t", "exec", "await tools.mcp__weather__forecast({});")]);
    expect(direct).toMatchObject({ verb: "working", target: "weather.forecast" });
    expect(wrapped).toEqual(direct);
  });
});

describe("lifecycleKnown", () => {
  it("tells a transcript that never published a state from one that says it is idle", () => {
    // Both read `idle` to `sessionActivity`; only the second is a fact the round header may build on.
    const mirror = [evt(1, "user_message", { text: "go" }), call(2, "t-1", "Bash", { command: "pnpm test" })];
    expect(lifecycleKnown(mirror)).toBe(false);
    expect(lifecycleKnown([running(1), ...mirror.map((e) => ({ ...e, seq: e.seq + 1 })), idle(4)])).toBe(true);
    expect(lifecycleKnown([])).toBe(false);
  });

  it("does not let an earlier round's edge speak for the newest one", () => {
    // A conversation CADRE ran and a person then resumed in a terminal: edges up to the resume,
    // none after. The round in flight is as unknown as a mirror's, whatever came before it.
    expect(
      lifecycleKnown([running(1), idle(2), evt(3, "user_message", { text: "again" }), call(4, "t-2", "Bash", {})]),
    ).toBe(false);
    // The edge that settles a round lands below its prompt, so a round the daemon saw is known.
    expect(lifecycleKnown([evt(1, "user_message", { text: "go" }), running(2), idle(3)])).toBe(true);
  });

  it("recognizes a mirrored turn's completion without treating newer work as finished", () => {
    const mirror = [evt(1, "user_message", { text: "rebuild and start" }),
      call(2, "t-1", "Bash", {}), result(3, "t-1"),
      evt(4, "assistant_text", { text: "Started." })];
    for (const phase of ["turn_duration", "away_summary", "task_complete", "turn_aborted"]) {
      const finished = [...mirror, evt(5, "status", { phase })];
      expect(lifecycleKnown(finished)).toBe(true);
      expect(lifecycleKnown([...finished, evt(6, "status", { phase: "stop_hook_summary" })])).toBe(true);
      expect(lifecycleKnown([...finished, call(6, "t-2", "Bash", {})])).toBe(false);
      expect(lifecycleKnown([...finished, evt(6, "status", { phase: "task_started" })])).toBe(false);
      expect(lifecycleKnown([...finished, evt(6, "status", { phase: "thinking_tokens" })])).toBe(false);
      expect(lifecycleKnown([...finished, evt(6, "status", { phase: "responding" })])).toBe(false);
      expect(lifecycleKnown([...finished, evt(6, "user_message", { text: "again" })])).toBe(false);
    }
  });
});

describe("sessionActivity", () => {
  it("shows nothing at all when the session has never published a state", () => {
    // A mirrored conversation is exactly this: events, and no state edge, because re-reading a
    // transcript is not a running session. It must not render a strip that says otherwise.
    expect(sessionActivity([evt(1, "assistant_text", { text: "hi" })])).toEqual({ kind: "idle" });
  });

  it("shows nothing once the turn has settled", () => {
    expect(sessionActivity([running(1), evt(2, "assistant_text", { text: "hi" }), idle(3)])).toEqual({
      kind: "idle",
    });
  });

  it("names the verb and the target of the call in flight", () => {
    const activity = sessionActivity([
      evt(1, "user_message", { text: "go" }),
      running(2),
      call(3, "t-1", "Read", { file_path: "D:\\cadre\\packages\\client\\src\\convert.ts" }),
    ]);
    expect(activity).toEqual({
      kind: "running",
      since: "2026-08-21T10:00:02Z",
      verb: "reading",
      target: "convert.ts",
      toolCallId: "t-1",
      progressAt: "2026-08-21T10:00:03Z",
    });
  });

  it("falls back to working once the call it was describing has returned", () => {
    const activity = sessionActivity([running(1), call(2, "t-1", "Read", { file_path: "a.ts" }), result(3, "t-1")]);
    expect(activity).toMatchObject({ kind: "running", verb: "working" });
    expect(activity).not.toHaveProperty("target");
  });

  /*
   * The gap this whole pair of changes exists for. `claude` sends five to nine
   * `system { subtype: "thinking_tokens" }` frames before the first word of reasoning arrives, and
   * the adapter passes each through as a status phase; until they were read here, the seconds a user
   * stares at said `Working…`.
   */
  it("says thinking during the wordless heartbeat, before any words arrive", () => {
    const activity = sessionActivity([
      evt(1, "user_message", { text: "go" }),
      running(2),
      evt(3, "status", { phase: "thinking_tokens" }),
      evt(4, "status", { phase: "thinking_tokens" }),
    ]);
    expect(activity).toEqual({ kind: "running", since: "2026-08-21T10:00:02Z", progressAt: "2026-08-21T10:00:04Z", verb: "thinking" });
  });

  it("keeps quoting the thought when a heartbeat lands after the words", () => {
    // Measured order puts the heartbeats first, so this is the case the observed order never
    // exercises - and exactly the one that breaks if a heartbeat is allowed to clear the run.
    const activity = sessionActivity([
      running(1),
      evt(2, "status", { phase: "thinking", detail: "weighing the two flush orders" }),
      evt(3, "status", { phase: "thinking_tokens" }),
    ]);
    expect(activity).toMatchObject({ verb: "thinking", thought: "weighing the two flush orders" });
  });

  it("does not revive a finished thought when a heartbeat follows other work", () => {
    // Structurally impossible today - every arm but the two thinking ones falls through the reset -
    // but it is the interleaving that would show a stale quote if one ever gained an early `continue`,
    // and the assertion costs less than re-deriving that each time the loop is edited.
    const activity = sessionActivity([
      running(1),
      evt(2, "status", { phase: "thinking", detail: "the old thought" }),
      evt(3, "assistant_text", { text: "here is the answer" }),
      evt(4, "status", { phase: "thinking_tokens" }),
    ]);
    expect(activity).toEqual({ kind: "running", since: "2026-08-21T10:00:01Z", progressAt: "2026-08-21T10:00:04Z", verb: "thinking" });
  });

  it("does not read a degradation notice as a heartbeat", () => {
    // `structured` present means #93's notice, which is a real row with a real reason and must go on
    // clearing the run like any other event.
    const activity = sessionActivity([
      running(1),
      evt(2, "status", { phase: "thinking_tokens", structured: false, reason: "unknown shape" }),
    ]);
    expect(activity).toMatchObject({ verb: "working" });
  });

  it("reads a thought newer than the last result as thinking", () => {
    const activity = sessionActivity([
      running(1),
      call(2, "t-1", "Read", { file_path: "a.ts" }),
      result(3, "t-1"),
      evt(4, "agent_thought_chunk", { text: "considering" }),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "thinking" });
  });

  it("names a Codex shell call by its program, not its tool name (#1029)", () => {
    for (const [name, input] of [
      ["exec_command", { cmd: "cargo build -p cadre-cli" }],
      ["shell_command", { command: "cargo build", workdir: "/x" }],
      ["commandExecution", { command: "cargo build" }],
    ] as const) {
      expect(sessionActivity([running(1), call(2, "t-1", name, input)])).toMatchObject({ verb: "running", target: "cargo" });
    }
  });

  it("keeps the older call when a newer one has already returned", () => {
    // Two calls, the newer settled: the strip must describe the one still outstanding rather than
    // the most recent `tool_call` event in the array.
    const activity = sessionActivity([
      running(1),
      call(2, "t-1", "Bash", { command: "pnpm test --filter x" }),
      call(3, "t-2", "Read", { file_path: "a.ts" }),
      result(4, "t-2"),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "running", target: "pnpm" });
  });

  it("retires both calls when a wire id was reused, rather than reporting a finished one", () => {
    // A `toolCallId` is not unique — `convert.ts` keeps a queue per id for that reason. Counting
    // results rather than collecting ids into a set is what keeps the second pairing possible;
    // with a set the two results cancel once and the older, finished call reads as in flight.
    const activity = sessionActivity([
      running(1),
      call(2, "dup", "Read", { file_path: "a.ts" }),
      call(3, "dup", "Read", { file_path: "b.ts" }),
      result(4, "dup"),
      result(5, "dup"),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "working" });
    expect(activity).not.toHaveProperty("target");
  });

  it("spends a reused id on the oldest call, so the newer one is the one still running", () => {
    // `convert.ts`'s `takeCall` picks oldest-first within each tier, so `call A, call B, result`
    // settles A and leaves B outstanding. Reading the same three events the other way round would
    // put the strip and the scrollback in disagreement about which call is in flight.
    const activity = sessionActivity([
      running(1),
      call(2, "dup", "Read", { file_path: "first.ts" }),
      call(3, "dup", "Read", { file_path: "second.ts" }),
      result(4, "dup"),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "reading", target: "second.ts" });
  });

  it("degrades an unrecognised tool to its name rather than dropping it", () => {
    const activity = sessionActivity([running(1), call(2, "t-1", "UnregisteredTool", { city: "Oslo" })]);
    expect(activity).toMatchObject({ kind: "running", verb: "running", target: "UnregisteredTool" });
  });

  it("reports a session blocked on a person as requires_action", () => {
    const activity = sessionActivity([
      running(1),
      evt(2, "permission_request", { requestId: "r-1" }),
      evt(3, "state_update", { state: "requires_action" }),
    ]);
    expect(activity).toEqual({ kind: "requires_action", since: "2026-08-21T10:00:03Z" });
  });

  it("does not describe a call from the turn before this one", () => {
    // The scan stops at the prompt that opened the turn. Without that boundary the strip would
    // still be reading a file the previous turn opened and never closed.
    const activity = sessionActivity([
      running(1),
      call(2, "t-1", "Read", { file_path: "old.ts" }),
      evt(3, "user_message", { text: "again" }),
      running(4),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "working" });
  });

  it("truncates a target long enough to push the composer off the line", () => {
    const activity = sessionActivity([running(1), call(2, "t-1", "Grep", { pattern: "x".repeat(200) })]);
    const target = (activity as { target?: string }).target ?? "";
    expect(target.length).toBe(40);
    expect(target.endsWith("…")).toBe(true);
  });
});

/**
 * **What** the agent is thinking, not merely that it is.
 *
 * `Thinking…` for a two-minute reasoning turn says nothing a spinner did not already say, and the
 * text is on the wire either way. Both sources feed it, through `convert.ts`'s own `thinkingPiece`,
 * so the strip and the scrollback cannot disagree about what counts as reasoning or where one run
 * ends.
 */
describe("sessionActivity - the current thought", () => {
  const chunk = (seq: number, text: string) => evt(seq, "agent_thought_chunk", { text });
  const thought = (seq: number, detail: string) => evt(seq, "status", { phase: "thinking", detail });

  it("shows the newest line of a streamed thought", () => {
    const activity = sessionActivity([running(1), chunk(2, "Weighing two designs.\nThe cheap"), chunk(3, "er one wins")]);
    // The fragments are joined before the line is taken: a chunk is half a word, and reading only
    // the newest event would put "er one wins" above the composer.
    expect(activity).toMatchObject({ kind: "running", verb: "thinking", thought: "The cheaper one wins" });
  });

  it("shows a whole tail status, which is the mirror's granularity", () => {
    const activity = sessionActivity([running(1), thought(2, "first"), thought(3, "second")]);
    expect(activity).toMatchObject({ kind: "running", verb: "thinking", thought: "second" });
  });

  it("starts a new thought after the agent did something", () => {
    // `convert.ts` closes an open run on any other event for the same reason: reasoning resumed
    // after a tool call is a second thought, and gluing them makes a paragraph nobody wrote.
    const activity = sessionActivity([
      running(1),
      chunk(2, "reading it first"),
      call(3, "t-1", "Read", { file_path: "a.ts" }),
      result(4, "t-1"),
      chunk(5, "now I see"),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "thinking", thought: "now I see" });
  });

  it("keeps the tool call in front while one is in flight", () => {
    // A thought behind a running call is stale by definition — the call is what the agent is doing.
    const activity = sessionActivity([running(1), chunk(2, "let me look"), call(3, "t-1", "Read", { file_path: "a.ts" })]);
    expect(activity).toMatchObject({ kind: "running", verb: "reading", target: "a.ts" });
    expect(activity).not.toHaveProperty("thought");
  });

  it("never mistakes a degradation notice for reasoning", () => {
    // `status { phase: "thinking", structured: false }` is defect #93's notice, not a thought; it
    // must reach `StructureNotice` and it must not be quoted above the composer.
    const activity = sessionActivity([
      running(1),
      evt(2, "status", { phase: "thinking", structured: false, reason: "no transcript path" }),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "working" });
    expect(activity).not.toHaveProperty("thought");
  });

  it("says only that it is thinking when the thought is empty", () => {
    const activity = sessionActivity([running(1), chunk(2, "   ")]);
    expect(activity).toMatchObject({ kind: "running", verb: "thinking" });
    expect(activity).not.toHaveProperty("thought");
  });

  it("stops calling it thinking once the agent has said something else", () => {
    // The run's text is dropped the moment anything closes it, so a verb that outlived the words
    // would be claiming `Thinking` about a thought it can no longer quote. `assistant_text` rather
    // than a tool result on purpose: the result path was already handled, this one was not.
    const activity = sessionActivity([running(1), chunk(2, "weighing it up"), evt(3, "assistant_text", { text: "here" })]);
    expect(activity).toMatchObject({ kind: "running", verb: "working" });
    expect(activity).not.toHaveProperty("thought");
  });

  it("does not cut a thought through the middle of an astral character", () => {
    // `slice` counts UTF-16 units, so a pair straddling the limit leaves a lone surrogate and the
    // replacement glyph. Emoji in reasoning is ordinary model output, not a hostile input.
    const activity = sessionActivity([running(1), chunk(2, `${"a".repeat(118)}🙂${"b".repeat(50)}`)]);
    const thoughtText = (activity as { thought?: string }).thought ?? "";
    // A lone surrogate is not U+FFFD *in the string* - it only renders as one - so the check is
    // well-formedness plus the emoji surviving whole. With `u`, the class matches only unpaired
    // halves: a real pair is one code point above 0xFFFF and never enters it.
    expect(thoughtText).toMatch(/^[^\ud800-\udfff]*$/u);
    expect(thoughtText).toContain("🙂");
    expect(Array.from(thoughtText)).toHaveLength(120);
  });

  it("caps a thought at a line's worth, since it is model output on one line", () => {
    const activity = sessionActivity([running(1), chunk(2, "x".repeat(400))]);
    const thoughtText = (activity as { thought?: string }).thought ?? "";
    expect(thoughtText.length).toBe(120);
    expect(thoughtText.endsWith("…")).toBe(true);
  });

  /**
   * **A turn can contain more than one prompt, and the edge follows the first of them.**
   *
   * The daemon publishes `running` when it ingests a prompt and never re-announces it, so a turn
   * carrying two `user_message`s puts the second one *below* its own edge. A backward scan that
   * stopped at a prompt therefore reported `idle` about a session that was plainly working.
   *
   * Two ways to reach it, and the second is why this is fenced: two people sending at once, which
   * has always been possible; and a send queue flushing a batch, which makes it the ordinary case.
   */
  it("still finds the turn when a second prompt sits below the edge", () => {
    const activity = sessionActivity([
      evt(1, "user_message", { text: "check the win path" }),
      running(2),
      evt(3, "user_message", { text: "and add a test" }),
      call(4, "t-1", "Read", { file_path: "/tmp/a.ts" }),
    ]);
    expect(activity).toMatchObject({ kind: "running", verb: "reading", target: "a.ts" });
  });

  /** …and the settle still wins over the prompts above it, so a finished batch shows nothing. */
  it("shows nothing after a multi-prompt turn settles", () => {
    expect(
      sessionActivity([
        evt(1, "user_message", { text: "one" }),
        running(2),
        evt(3, "user_message", { text: "two" }),
        evt(4, "assistant_text", { text: "done" }),
        idle(5),
      ]),
    ).toEqual({ kind: "idle" });
  });

  /** A prompt with no edge anywhere is still nothing — the mirror case the scan must not invent. */
  it("shows nothing for prompts with no edge anywhere", () => {
    expect(
      sessionActivity([evt(1, "user_message", { text: "one" }), evt(2, "user_message", { text: "two" })]),
    ).toEqual({ kind: "idle" });
  });
});

describe("sessionActivity and a subagent's events (#1033)", () => {
  it("does not report what a subagent is running as this session's activity", () => {
    const own = [running(1), call(2, "t-1", "Bash", { command: "pnpm test" })];
    const child = evt(3, "tool_call", { toolCallId: "c-t", name: "Bash", input: { command: "rm -rf build" }, subagentId: "c-1" });
    // Everything but `progressAt`, which is the one field that *should* move: see the next case.
    expect({ ...sessionActivity([...own, child]), progressAt: undefined }).toEqual({ ...sessionActivity(own), progressAt: undefined });
  });

  it("counts a subagent's work as progress, so a delegation that is busy never reads as stalled (#1396)", () => {
    const own = [running(1), call(2, "t-1", "Task", { description: "audit" })];
    const child = evt(9, "tool_call", { toolCallId: "c-t", name: "Bash", input: { command: "ls" }, subagentId: "c-1" });
    expect(sessionActivity([...own, child])).toMatchObject({ verb: "delegating", progressAt: "2026-08-21T10:00:09Z" });
  });
});

describe("what the stall notice measures (#1396)", () => {
  it("is the newest event of the turn, or the edge when nothing followed it", () => {
    expect(sessionActivity([running(1)])).toMatchObject({ progressAt: "2026-08-21T10:00:01Z" });
    expect(sessionActivity([running(1), call(5, "t-1", "Bash", { command: "sleep 900" })]))
      .toMatchObject({ verb: "running", target: "sleep", progressAt: "2026-08-21T10:00:05Z" });
    // A heartbeat is the model still producing tokens, which is progress even with no words.
    expect(sessionActivity([running(1), evt(7, "status", { phase: "thinking_tokens" })]))
      .toMatchObject({ progressAt: "2026-08-21T10:00:07Z" });
  });

  it("names the call that finished last when the turn went quiet after it - the #1396 shape", () => {
    const stuck = sessionActivity([running(1), call(2, "t-1", "Bash", { command: "sleep 1" }), result(3, "t-1")]);
    expect(stuck).toEqual({ kind: "running", since: "2026-08-21T10:00:01Z", progressAt: "2026-08-21T10:00:03Z", verb: "working", after: "Bash" });
    // Anything after the result is the agent moving on, so it no longer names the call.
    const moved = sessionActivity([running(1), call(2, "t-1", "Bash", {}), result(3, "t-1"), evt(4, "assistant_text", { text: "done" })]);
    expect(moved).not.toHaveProperty("after");
  });

  it("maps Antigravity tools and ACP kinds onto CADRE activity verbs", () => {
    expect(sessionActivity([running(1), call(2, "t-1", "read_file", { Path: "D:\\cadre\\AGENTS.md" })]))
      .toMatchObject({ verb: "reading", target: "AGENTS.md" });
    expect(sessionActivity([running(1), call(2, "t-1", "run_command", { CommandLine: "cargo test --workspace" })]))
      .toMatchObject({ verb: "running", target: "cargo" });
    expect(sessionActivity([running(1), call(2, "t-1", "edit_file", { Path: "/repo/a.ts" })]))
      .toMatchObject({ verb: "editing", target: "a.ts" });
    expect(sessionActivity([running(1), call(2, "t-1", "write_file", { Path: "/repo/b.ts" })]))
      .toMatchObject({ verb: "writing", target: "b.ts" });
    expect(sessionActivity([running(1), call(2, "t-1", "search_web", { query: "vitest" })]))
      .toMatchObject({ verb: "searching", target: "vitest" });
    expect(sessionActivity([running(1), call(2, "t-1", "invoke_subagent", { Role: "Reviewer" })]))
      .toMatchObject({ verb: "delegating", target: "Reviewer" });
    expect(sessionActivity([running(1), call(2, "t-1", "update_steps", { steps: [] })]))
      .toMatchObject({ verb: "planning" });
    expect(sessionActivity([running(1), evt(2, "tool_call", { toolCallId: "t-1", name: "Read README", kind: "read", input: { path: "/repo/README.md" } })]))
      .toMatchObject({ verb: "reading", target: "README.md" });
  });
});

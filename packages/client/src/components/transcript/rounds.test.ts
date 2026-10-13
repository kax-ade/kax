import { describe, expect, it } from "vitest";
// The library's own conversion, run over our converter's output, so the part shapes these rules are
// tested against are the ones a renderer actually receives. See the last block in this file.
import { unstable_convertExternalMessages as convertExternalMessages } from "@cadre/assistant-ui-base";
import type { SessionEventMsg } from "@cadre/protocol";

import { DATA_PART, eventsToMessages, type ConverterMessage } from "./convert.js";
import {
  dataPartName,
  indexRounds,
  planAgentRun,
  splitRounds,
  tailOwnerIndex,
  type RoundMessageLike,
} from "./rounds.js";

const text = (body: string) => ({ type: "text", text: body });
const tool = (toolName: string, isError?: boolean) => ({ type: "tool-call", toolName, ...(isError === undefined ? {} : { isError }) });
const data = (type: string, payload: unknown = {}) => ({ type, data: payload });

/**
 * One machinery row, which is what the eight former aside part types became.
 *
 * `level` and `kind` are the two fields this module reads: a round fails on `level === "error"`, and
 * survival past a fold is decided by the level plus the three permission kinds. Defaulted to a
 * middling `info` with no kind, so a case that cares about neither says neither.
 */
const log = (level = "info", kind = "status") => data(DATA_PART.log, { level, kind, lines: [] });

function user(
  id: string,
  body: string,
  span?: { startedAt: string; endedAt: string; outcome?: string },
): RoundMessageLike {
  return {
    id,
    role: "user",
    content: [text(body)],
    metadata: { custom: span === undefined ? {} : { round: span } },
  };
}

function agent(id: string, content: readonly unknown[]): RoundMessageLike {
  return { id, role: "assistant", content };
}

describe("indexRounds", () => {
  it("indexes the visible reply when a transcript opens before its first loaded prompt", () => {
    const messages = [agent("a0", [text("continuing the rebuild")]), user("u1", "next"), agent("a1", [text("done")])];
    expect(indexRounds(messages).map((round) => ({ key: round.key, index: round.index })))
      .toEqual([{ key: "a0", index: 0 }, { key: "u1", index: 1 }]);
    expect(indexRounds(messages).map((round) => round.key)).toEqual(splitRounds(messages).map((round) => round.key));
    expect(indexRounds([messages[0]!])).toEqual([{ key: "a0", index: 0, prompt: "", outcome: undefined }]);
    expect(indexRounds([])).toEqual([]);
  });
  it("names every prompt, with where it sits and how its round ended", () => {
    const index = indexRounds([
      user("u1", "first\nand a second line nobody needs"),
      agent("a1", [tool("Bash"), text("done")]),
      user("u2", "second", { startedAt: "t0", endedAt: "t1", outcome: "failed" }),
      agent("a2", [text("also done")]),
    ]);
    expect(index).toEqual([
      { key: "u1", index: 0, prompt: "first", outcome: undefined },
      { key: "u2", index: 2, prompt: "second", outcome: "failed" },
    ]);
  });

  /**
   * The whole reason this is a separate pass: the rail has to index the **conversation**, and the
   * conversation is the only thing that knows about a round the window is holding back.
   *
   * Asserted as "more rounds than `splitRounds` finds in the window", because that comparison is
   * exactly the bug — the rail was fed the runtime's messages, so a two-hundred-round conversation
   * got a dozen dots and said nothing about the rest.
   */
  it("indexes rounds the window would have hidden", () => {
    const whole: RoundMessageLike[] = [];
    for (let i = 0; i < 40; i += 1) {
      whole.push(user(`u${i}`, `prompt ${i}`), agent(`a${i}`, [text("ok")]));
    }
    const window = whole.slice(-10);
    expect(splitRounds(window)).toHaveLength(5);
    expect(indexRounds(whole)).toHaveLength(40);
    expect(indexRounds(whole)[0]).toMatchObject({ key: "u0", index: 0 });
  });

  it("skips everything that is not a human turn, tool results included", () => {
    const index = indexRounds([
      user("u1", "go"),
      { id: "t1", role: "tool", content: [] },
      agent("a1", [text("ok")]),
    ]);
    expect(index.map((round) => round.key)).toEqual(["u1"]);
  });
});

describe("splitRounds", () => {
  it("opens a round at each user message and closes it before the next", () => {
    const rounds = splitRounds([
      user("u1", "first"),
      agent("a1", [tool("Bash"), text("done")]),
      user("u2", "second"),
      agent("a2", [text("also done")]),
    ]);
    expect(rounds.map((r) => r.messageIds)).toEqual([["u1", "a1"], ["u2", "a2"]]);
    expect(rounds.map((r) => r.promptId)).toEqual(["u1", "u2"]);
  });

  it("gives two consecutive user messages a round each", () => {
    // Two people typing in one session. "Ends before the next user message" says this directly.
    const rounds = splitRounds([user("u1", "one"), user("u2", "two"), agent("a1", [text("hi")])]);
    expect(rounds.map((r) => r.messageIds)).toEqual([["u1"], ["u2", "a1"]]);
  });

  it("puts agent output that precedes any human turn in a round that cannot collapse", () => {
    // A mirrored transcript can open mid-reply. There is no prompt, so there is nothing this is a
    // round *of* - collapsing it would hide the top of the conversation behind a summary of nothing.
    const rounds = splitRounds([agent("a0", [text("...continuing")]), user("u1", "ok"), agent("a1", [text("sure")])]);
    expect(rounds).toHaveLength(2);
    expect(rounds[0]?.promptId).toBeUndefined();
    expect(rounds[0]?.collapsible).toBe(false);
    expect(rounds[1]?.collapsible).toBe(true);
  });

  it("keys a round on its prompt, and a headless one on its first message", () => {
    const rounds = splitRounds([agent("a0", [text("x")]), user("u1", "ok")]);
    expect(rounds.map((r) => r.key)).toEqual(["a0", "u1"]);
  });

  it("counts every tool call in the round", () => {
    const rounds = splitRounds([
      user("u1", "go"),
      agent("a1", [tool("Bash"), tool("Read"), text("mid"), tool("Edit")]),
    ]);
    expect(rounds[0]?.toolCalls).toBe(3);
  });

  it("marks a round failed when a tool call errored", () => {
    const rounds = splitRounds([user("u1", "go"), agent("a1", [tool("Bash", true), text("sorry")])]);
    expect(rounds[0]?.failed).toBe(true);
  });

  it("marks a round failed when it carries an error-level row", () => {
    // By the row's **level**, not by its part type, since the eight aside types became one. An
    // `error` event is the only thing that used to reach this check, and this is what it looks like.
    const rounds = splitRounds([user("u1", "go"), agent("a1", [log("error", "error")])]);
    expect(rounds[0]?.failed).toBe(true);
  });

  /**
   * A warning is not a failure, and the distinction is why this is a level test rather than a
   * membership test. The terminal dying is worth a visible row that survives a fold; it is not the
   * round reporting that its own work broke, and colouring the round red for it would teach readers
   * to ignore the colour - the same argument `CadreRoundSpan.outcome` records.
   */
  it("does not mark a round failed for a warning", () => {
    const rounds = splitRounds([user("u1", "go"), agent("a1", [log("warn")])]);
    expect(rounds[0]?.failed).toBe(false);
  });

  it("does not mark a round failed for a tool call that merely has no result yet", () => {
    // `isError: undefined` is a call in flight, which is the ordinary state of a running round.
    const rounds = splitRounds([user("u1", "go"), agent("a1", [tool("Bash")])]);
    expect(rounds[0]?.failed).toBe(false);
  });

  it("reads the span off the prompt, which is where the fold cannot lose it", () => {
    const rounds = splitRounds([
      user("u1", "go", { startedAt: "2026-08-31T10:00:00.000Z", endedAt: "2026-08-31T10:04:12.000Z" }),
      agent("a1", [tool("Bash"), text("done")]),
    ]);
    expect(rounds[0]?.startedAt).toBe("2026-08-31T10:00:00.000Z");
    expect(rounds[0]?.endedAt).toBe("2026-08-31T10:04:12.000Z");
  });

  it("leaves the span undefined when the prompt carries none", () => {
    const rounds = splitRounds([user("u1", "go"), agent("a1", [text("done")])]);
    expect(rounds[0]?.startedAt).toBeUndefined();
    expect(rounds[0]?.endedAt).toBeUndefined();
  });

  it("refuses a half-written span rather than passing a non-string on to the clock", () => {
    // Reachable from an archive written by an older client. `NaN` through `elapsedMs` clamps to
    // `0s`, which *claims* the round was instant; saying nothing is the truth.
    const rounds = splitRounds([
      { id: "u1", role: "user", content: [text("go")], metadata: { custom: { round: { startedAt: 12345 } } } },
    ]);
    expect(rounds[0]?.startedAt).toBeUndefined();
    expect(rounds[0]?.endedAt).toBeUndefined();
  });

  it("takes the prompt's first line, collapsed and capped, for the rail", () => {
    const rounds = splitRounds([user("u1", "  Review the sidebar layout.  \nAnd the chat list.")]);
    expect(rounds[0]?.prompt).toBe("Review the sidebar layout.");
  });

  it("reports no intermediate work for a round that is only an answer", () => {
    // Nothing to fold away, so the summary row must not appear at all.
    const rounds = splitRounds([user("u1", "hi"), agent("a1", [text("hello")])]);
    expect(rounds[0]?.hasIntermediate).toBe(false);
  });

  it("reports intermediate work when anything precedes the answer", () => {
    const rounds = splitRounds([user("u1", "hi"), agent("a1", [tool("Bash"), text("hello")])]);
    expect(rounds[0]?.hasIntermediate).toBe(true);
  });

  it("returns nothing for an empty thread", () => {
    expect(splitRounds([])).toEqual([]);
  });
});

describe("round images", () => {
  it("collects the images the round's work produced, across its agent messages", () => {
    const write = { type: "tool-call", toolName: "Write", argsText: JSON.stringify({ file_path: "/w/a.png" }), result: "ok" };
    const generate = { type: "tool-call", toolName: "image_generation", argsText: "{}", result: "/w/b.png" };
    const [round] = splitRounds([user("u1", "go"), agent("a1", [write, text("made one")]), agent("a2", [generate, text("and another")])]);
    expect(round?.images.map((image) => image.kind === "file" && image.path)).toEqual(["/w/a.png", "/w/b.png"]);
  });

  it("collects none for a round that only talked", () => {
    const [round] = splitRounds([user("u1", "go"), agent("a1", [text("hello")])]);
    expect(round?.images).toEqual([]);
  });
});

describe("tailOwnerIndex", () => {
  it("is the position of the message the round's trailing text sits in", () => {
    expect(tailOwnerIndex([agent("a1", [tool("Bash")]), agent("a2", [text("done")])])).toBe(1);
  });

  it("is undefined when the round ended on work rather than on speech", () => {
    // "Let me check the tests" followed by four minutes of cargo is not an answer, in one message
    // or in two. Showing it as one would dress an unfinished round as a finished one.
    expect(tailOwnerIndex([agent("a1", [text("early")]), agent("a2", [tool("Bash")])])).toBeUndefined();
    expect(tailOwnerIndex([agent("a1", [tool("Bash")])])).toBeUndefined();
  });

  it("is not decided by a message carrying only always-visible asides", () => {
    // A time divider landing after the answer must not erase it.
    expect(tailOwnerIndex([agent("a1", [text("done")]), agent("a2", [data(DATA_PART.timeDivider)])])).toBe(0);
  });

  /**
   * #1062: **an aside is not work**, so one arriving after the answer does not take the answer away.
   *
   * The set of parts that could sit here used to be the always-visible asides alone — a time divider,
   * an error row, a permission notice — and anything else read as "this message ended on work". But
   * Claude Code writes an `away_summary` ("Session summary") record into the transcript minutes after
   * a turn ends, and an ordinary `info` machinery row, a plan or a thinking block can land there too.
   * Any of them made the round look unfinished: it lost its answer, the closing paragraph was classed
   * as intermediate, and a finished round folded it away — the report was a round showing only its
   * edited-files and images cards. Only a **tool call** means work.
   */
  it("survives any aside after the answer, not just the always-visible ones", () => {
    expect(tailOwnerIndex([agent("a1", [text("done")]), agent("a2", [log()])])).toBe(0);
    expect(tailOwnerIndex([agent("a1", [text("done")]), agent("a2", [data(DATA_PART.plan, { entries: [] })])])).toBe(0);
    expect(tailOwnerIndex([agent("a1", [text("done")]), agent("a2", [data(DATA_PART.thinking, { segments: [] })])])).toBe(0);
    // The answer and the aside in one message, in the order the transcript really has them.
    expect(tailOwnerIndex([agent("a1", [text("done"), log()])])).toBe(0);
  });

  it("keeps the answer of a message that has no id at all", () => {
    /*
      A **position**, not an id, and this is the case that decides it. `id` is optional on
      `RoundMessageLike`, and returning `message.id` made "no tail" and "the tail has no id" the same
      `undefined` - so an id-less message's closing paragraph was classified as *work* and vanished
      the moment the round folded. Found by an independent review pass, not by a screenshot: the
      product's messages all carry ids, so nothing on screen would ever have shown it.
    */
    const rounds = splitRounds([
      user("u1", "go"),
      { role: "assistant", content: [tool("Bash"), text("the answer")] },
    ]);
    expect(rounds[0]?.hasIntermediate).toBe(true);
    const idless = { role: "assistant", content: [tool("Bash"), text("the answer")] };
    expect(tailOwnerIndex([idless])).toBe(0);
    expect(planAgentRun(idless.content, true)).toEqual([
      { kind: "tool-run", indices: [0], tools: ["Bash"], members: [0], thoughts: [] },
      { kind: "part", index: 1, visibility: "tail" },
    ]);
  });
});

describe("planAgentRun", () => {
  it("makes the trailing text the tail and everything before it intermediate", () => {
    expect(planAgentRun([text("thinking out loud"), tool("Bash"), text("the answer")], true)).toEqual([
      { kind: "part", index: 0, visibility: "intermediate" },
      { kind: "tool-run", indices: [1], tools: ["Bash"], members: [1], thoughts: [] },
      { kind: "part", index: 2, visibility: "tail" },
    ]);
  });

  it("keeps every paragraph of a multi-part answer, not just the last one", () => {
    /*
      The defect a realistic fixture caught. Claude emits one `assistant_text` per block, so a
      three-paragraph reply arrives as three events and merges into three consecutive text parts.
      Keeping only the last showed the closing sentence and folded the headings, the code block and
      the table away with the *tool calls* - which is not what "show the last agent message" asks
      for. From a reader's side the reply is one message; the split is an artefact of streaming.
    */
    expect(planAgentRun([tool("Bash"), text("first"), text("second"), text("third")], true)).toEqual([
      { kind: "tool-run", indices: [0], tools: ["Bash"], members: [0], thoughts: [] },
      { kind: "part", index: 1, visibility: "tail" },
      { kind: "part", index: 2, visibility: "tail" },
      { kind: "part", index: 3, visibility: "tail" },
    ]);
  });

  it("cuts the run at a tool call, so a paragraph that introduced work stays with it", () => {
    // "Let me check the tests" belongs with the tests, not with the answer that came after them.
    expect(planAgentRun([text("preamble"), tool("Bash"), text("answer a"), text("answer b")], true)).toEqual([
      { kind: "part", index: 0, visibility: "intermediate" },
      { kind: "tool-run", indices: [1], tools: ["Bash"], members: [1], thoughts: [] },
      { kind: "part", index: 2, visibility: "tail" },
      { kind: "part", index: 3, visibility: "tail" },
    ]);
  });

  it("lets an always-visible aside sit inside the answer without cutting it", () => {
    // A time divider between two paragraphs is furniture, not work: it must not turn the paragraph
    // above it into intermediate output.
    expect(planAgentRun([text("first"), data(DATA_PART.timeDivider), text("second")], true)).toEqual([
      { kind: "part", index: 0, visibility: "tail" },
      { kind: "part", index: 1, visibility: "always" },
      { kind: "part", index: 2, visibility: "tail" },
    ]);
  });

  it("leaves a trailing tool call intermediate, so the round shows the summary alone", () => {
    expect(planAgentRun([text("working"), tool("Bash")], true)).toEqual([
      { kind: "part", index: 0, visibility: "intermediate" },
      { kind: "tool-run", indices: [1], tools: ["Bash"], members: [1], thoughts: [] },
    ]);
  });

  it("claims no tail when the message does not own it", () => {
    // An earlier agent message in a round whose last text lives in a later one.
    expect(planAgentRun([text("early")], false)).toEqual([
      { kind: "part", index: 0, visibility: "intermediate" },
    ]);
  });

  it("groups a run of consecutive tool calls, naming each tool once in first-use order", () => {
    expect(planAgentRun([tool("Bash"), tool("Edit"), tool("Bash"), text("done")], true)).toEqual([
      { kind: "tool-run", indices: [0, 1, 2], tools: ["Bash", "Edit"], members: [0, 1, 2], thoughts: [] },
      { kind: "part", index: 3, visibility: "tail" },
    ]);
  });

  it("emits a run of one as a run, so a call keeps its ancestry as the next one arrives", () => {
    /*
      A lone call used to be a plain part, because a disclosure round one line adds a click and hides
      nothing. That argument survives — `ToolRun` draws no header for a single call — but the *slot*
      has to be a run from the start: otherwise the first call of a streaming burst changes DOM parent
      the moment the second arrives, React remounts it, and a call the reader had opened snaps shut.
    */
    expect(planAgentRun([tool("Bash"), text("x"), tool("Edit"), text("done")], true)).toEqual([
      { kind: "tool-run", indices: [0], tools: ["Bash"], members: [0], thoughts: [] },
      { kind: "part", index: 1, visibility: "intermediate" },
      { kind: "tool-run", indices: [2], tools: ["Edit"], members: [2], thoughts: [] },
      { kind: "part", index: 3, visibility: "tail" },
    ]);
  });

  it("keeps the run's identity as it grows, which is what makes the remount impossible", () => {
    // The first call's index is the group's identity (the renderer keys on its `toolCallId`), and it
    // is unchanged by a second call joining. That invariant is the fix; this pins it.
    const one = planAgentRun([tool("Bash")], false);
    const two = planAgentRun([tool("Bash"), tool("Edit")], false);
    expect(one[0]).toMatchObject({ kind: "tool-run", indices: [0] });
    expect(two[0]).toMatchObject({ kind: "tool-run", indices: [0, 1] });
  });

  it("breaks a run on anything that is not a tool call", () => {
    expect(planAgentRun([tool("Bash"), tool("Read"), text("note"), tool("Edit"), tool("Write")], false)).toEqual([
      { kind: "tool-run", indices: [0, 1], tools: ["Bash", "Read"], members: [0, 1], thoughts: [] },
      { kind: "part", index: 2, visibility: "intermediate" },
      { kind: "tool-run", indices: [3, 4], tools: ["Edit", "Write"], members: [3, 4], thoughts: [] },
    ]);
  });

  /*
    Codex reasons between its commands, so thinking has to join the run or every command is a run of
    one and "Ran commands" never forms (#1029). The run's header shows the last of it.
  */
  it("folds thinking that leads into a call into the run, so interleaved reasoning does not split it", () => {
    const thought = () => data(DATA_PART.thinking, { segments: ["**Planning**"], startedAt: "", endedAt: "" });
    expect(planAgentRun([thought(), tool("Bash"), thought(), tool("Bash"), text("done")], true)).toEqual([
      { kind: "tool-run", indices: [1, 3], tools: ["Bash"], members: [0, 1, 2, 3], thoughts: [0, 2] },
      { kind: "part", index: 4, visibility: "tail" },
    ]);
  });

  it("keeps thinking about the answer out of the run, and live thinking after the last call in it", () => {
    const thought = () => data(DATA_PART.thinking, { segments: ["x"], startedAt: "", endedAt: "" });
    // Followed by the answer: it is about the answer, and drawn on its own.
    expect(planAgentRun([tool("Bash"), thought(), text("done")], true)).toEqual([
      { kind: "tool-run", indices: [0], tools: ["Bash"], members: [0], thoughts: [] },
      { kind: "part", index: 1, visibility: "intermediate" },
      { kind: "part", index: 2, visibility: "tail" },
    ]);
    // At the end of a message still streaming: it is what the agent is thinking now.
    expect(planAgentRun([tool("Bash"), thought()], false)).toEqual([
      { kind: "tool-run", indices: [0], tools: ["Bash"], members: [0, 1], thoughts: [1] },
    ]);
    // Thinking with no call after it at all is never a run.
    expect(planAgentRun([thought(), text("done")], true)).toEqual([
      { kind: "part", index: 0, visibility: "intermediate" },
      { kind: "part", index: 1, visibility: "tail" },
    ]);
  });

  it("keeps an error visible whatever the round is doing", () => {
    expect(planAgentRun([tool("Bash"), log("error", "error"), text("done")], true)).toEqual([
      { kind: "tool-run", indices: [0], tools: ["Bash"], members: [0], thoughts: [] },
      { kind: "part", index: 1, visibility: "always" },
      { kind: "part", index: 2, visibility: "tail" },
    ]);
  });

  /**
   * New with the ladder, and deliberately so: a summary reading `ran for 4m 12s` over a hidden
   * warning that the terminal died makes the transcript claim less than it knows - which is the
   * exact argument the original always-visible set was chosen on.
   */
  it("keeps a warning visible past a fold, which it did not used to", () => {
    expect(planAgentRun([log("warn"), text("done")], true)).toEqual([
      { kind: "part", index: 0, visibility: "always" },
      { kind: "part", index: 1, visibility: "tail" },
    ]);
  });

  it("keeps a permission request and its outcome visible", () => {
    // By kind rather than by level: these are `info`, and `info` on its own folds away. A request is
    // by definition the thing waiting on the reader, and one kept without its outcome would read as
    // still outstanding for the rest of the session.
    const plan = planAgentRun(
      [log("info", "permission_request"), log("info", "approval_resolved"), log("info", "permission_withdrawn")],
      false,
    );
    expect(plan.every((slot) => slot.kind === "part" && slot.visibility === "always")).toBe(true);
  });

  it("keeps a time divider visible, because it orients the reader rather than reporting work", () => {
    expect(planAgentRun([data(DATA_PART.timeDivider, { at: "2026-08-31T10:00:00.000Z" })], false)).toEqual([
      { kind: "part", index: 0, visibility: "always" },
    ]);
  });

  it("treats reasoning, plans and ordinary log rows as work to be folded away", () => {
    const plan = planAgentRun(
      [data(DATA_PART.thinking), data(DATA_PART.plan), log("info"), log("debug"), text("done")],
      true,
    );
    expect(plan.slice(0, 4).every((slot) => slot.kind === "part" && slot.visibility === "intermediate")).toBe(true);
  });

  /**
   * A log part with no readable `data` must not take the round index down with it.
   *
   * `splitRounds` walks parts from two sources - the runtime's messages and the converter's own
   * output - and a fixture that hand-builds one without a `level` is reachable in tests and in any
   * future emitter. It folds like an ordinary row rather than throwing.
   */
  it("folds a log part whose data cannot be read, rather than failing", () => {
    const plan = planAgentRun([data(DATA_PART.log, undefined), text("done")], true);
    expect(plan[0]).toEqual({ kind: "part", index: 0, visibility: "intermediate" });
  });

  it("keeps every slot in document order, so an always-visible part breaks a run", () => {
    // Hoisting the error out to keep one group would move it away from the call it followed. Two
    // groups is the truthful shape: the failure happened *between* the two bursts.
    expect(planAgentRun([tool("Bash"), tool("Read"), log("error", "error"), tool("Edit"), tool("Write")], false)).toEqual([
      { kind: "tool-run", indices: [0, 1], tools: ["Bash", "Read"], members: [0, 1], thoughts: [] },
      { kind: "part", index: 2, visibility: "always" },
      { kind: "tool-run", indices: [3, 4], tools: ["Edit", "Write"], members: [3, 4], thoughts: [] },
    ]);
  });

  it("reports every distinct name and leaves the capping to the renderer", () => {
    // The cap is a presentation decision - how many fit on a row - and this module must not make
    // one, or the renderer cannot tell a three-tool run from a capped six-tool one.
    expect(
      planAgentRun([tool("Bash"), tool("Read"), tool("Edit"), tool("Write"), tool("Grep")], false),
    ).toEqual([{ kind: "tool-run", indices: [0, 1, 2, 3, 4], tools: ["Bash", "Read", "Edit", "Write", "Grep"], members: [0, 1, 2, 3, 4], thoughts: [] }]);
  });

  it("returns nothing for a message with no parts", () => {
    expect(planAgentRun([], true)).toEqual([]);
  });
});

describe("dataPartName", () => {
  it("reads the converter's spelling", () => {
    expect(dataPartName({ type: "data-cadre-error", data: {} })).toBe("cadre-error");
  });

  it("reads the library's spelling, which is what a renderer receives", () => {
    expect(dataPartName({ type: "data", name: "cadre-error", data: {} })).toBe("cadre-error");
  });

  it("is undefined for a part that is not a data part", () => {
    expect(dataPartName({ type: "text", text: "x" })).toBeUndefined();
    expect(dataPartName({ type: "tool-call", toolName: "Bash" })).toBeUndefined();
    expect(dataPartName({ type: "data" })).toBeUndefined();
    expect(dataPartName(undefined)).toBeUndefined();
  });
});

/**
 * The same rules again, against the shapes the **library** produces rather than the ones our
 * converter emits.
 *
 * This block exists because of a defect it would have caught. `fromThreadMessageLike` rewrites
 * `{ type: "data-cadre-error" }` to `{ type: "data", name: "cadre-error" }`, and the first version of
 * `ALWAYS_VISIBLE` compared against the converter's spelling — so every test above passed while an
 * `error` part was folded away with the work it exists to outlive, and a `data-*` part rendered as
 * nothing at all. Feeding the tests the same objects the renderer gets is the only way that class of
 * mistake is visible from a test.
 */
describe("rounds over library-normalized messages", () => {
  const SESSION = "s-1";

  function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown, ts = "2026-08-31T10:00:00.000Z"): SessionEventMsg {
    return { type: "session.event", sessionId: SESSION, seq, ts, event: { kind, data } };
  }

  function threadOf(events: readonly SessionEventMsg[]): RoundMessageLike[] {
    return convertExternalMessages<ConverterMessage>(
      eventsToMessages(events, SESSION),
      (m) => m,
      false,
      {},
    ) as unknown as RoundMessageLike[];
  }

  it("folds a whole agent run into one message, which is what the design rests on", () => {
    const thread = threadOf([
      evt(1, "user_message", { text: "go" }),
      evt(2, "tool_call", { id: "t1", name: "Bash", input: { command: "ls" } }),
      evt(3, "assistant_text", { text: "done" }),
    ]);
    expect(thread.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("keeps an error visible in a round the library normalized", () => {
    const thread = threadOf([
      evt(1, "user_message", { text: "go" }),
      evt(2, "tool_call", { id: "t1", name: "Bash", input: {} }),
      evt(3, "error", { message: "boom" }),
      evt(4, "assistant_text", { text: "sorry" }),
    ]);
    const rounds = splitRounds(thread);
    const agent = thread.find((m) => m.role === "assistant");
    const plan = planAgentRun(agent?.content ?? [], true);
    expect(plan.some((slot) => slot.kind === "part" && slot.visibility === "always")).toBe(true);
    expect(rounds[0]?.failed).toBe(true);
  });

  it("marks a round failed from a normalized errored tool call", () => {
    const rounds = splitRounds(
      threadOf([
        evt(1, "user_message", { text: "go" }),
        evt(2, "tool_call", { id: "t1", name: "Bash", input: {} }),
        evt(3, "tool_result", { id: "t1", output: "no", isError: true }),
      ]),
    );
    expect(rounds[0]?.failed).toBe(true);
    expect(rounds[0]?.toolCalls).toBe(1);
  });

  it("groups a normalized run of consecutive tool calls", () => {
    const thread = threadOf([
      evt(1, "user_message", { text: "go" }),
      evt(2, "tool_call", { id: "t1", name: "Bash", input: {} }),
      evt(3, "tool_call", { id: "t2", name: "Edit", input: {} }),
      evt(4, "assistant_text", { text: "done" }),
    ]);
    const agent = thread.find((m) => m.role === "assistant");
    expect(planAgentRun(agent?.content ?? [], true)).toEqual([
      { kind: "tool-run", indices: [0, 1], tools: ["Bash", "Edit"], members: [0, 1], thoughts: [] },
      { kind: "part", index: 2, visibility: "tail" },
    ]);
  });

  it("reads the round span off a normalized prompt", () => {
    const rounds = splitRounds(
      threadOf([
        evt(1, "user_message", { text: "go" }, "2026-08-31T10:00:00.000Z"),
        evt(2, "assistant_text", { text: "done" }, "2026-08-31T10:04:12.000Z"),
      ]),
    );
    expect(rounds[0]?.startedAt).toBe("2026-08-31T10:00:00.000Z");
    expect(rounds[0]?.endedAt).toBe("2026-08-31T10:04:12.000Z");
  });

  /**
   * The defect the round header's word exists to fix, end to end through the real converter.
   *
   * The agent runs a command, it fails, it retries, it finishes — and the round ends `end_turn`. The
   * header used to read "something failed" over that, because it inferred the verdict from the calls
   * rather than reading the one the session actually reported.
   *
   * Both halves are asserted: `failed` is still true (a call in there really did error, and the tool
   * run says so) and `outcome` is `done`. A fix that simply stopped tracking `failed` would pass a
   * one-sided version of this test and lose the signal the tool run needs.
   */
  it("reports a round that recovered from a failed call as done, not as failed", () => {
    const rounds = splitRounds(
      threadOf([
        evt(1, "user_message", { text: "run the suite" }, "2026-08-31T10:00:00.000Z"),
        evt(2, "tool_call", { id: "t1", name: "Bash", input: { command: "pnpm test" } }, "2026-08-31T10:00:01.000Z"),
        evt(3, "tool_result", { id: "t1", output: "ENOENT", isError: true }, "2026-08-31T10:00:02.000Z"),
        evt(4, "tool_call", { id: "t2", name: "Bash", input: { command: "cd x && pnpm test" } }, "2026-08-31T10:00:03.000Z"),
        evt(5, "tool_result", { id: "t2", output: "ok" }, "2026-08-31T10:00:04.000Z"),
        evt(6, "assistant_text", { text: "green" }, "2026-08-31T10:00:05.000Z"),
        evt(7, "state_update", { state: "idle", stopReason: "end_turn" }, "2026-08-31T10:00:06.000Z"),
      ]),
    );
    expect(rounds[0]?.outcome).toBe("done");
    expect(rounds[0]?.failed).toBe(true);
  });

  it("carries cancelled and failed verdicts through to the round", () => {
    const verdictOf = (stopReason: string) =>
      splitRounds(
        threadOf([
          evt(1, "user_message", { text: "go" }),
          evt(2, "assistant_text", { text: "working" }),
          evt(3, "state_update", { state: "idle", stopReason }),
        ]),
      )[0]?.outcome;
    expect(verdictOf("cancelled")).toBe("cancelled");
    expect(verdictOf("_stopped")).toBe("cancelled");
    expect(verdictOf("_error")).toBe("failed");
    expect(verdictOf("refusal")).toBe("done");
  });

  /**
   * **An unrecognised reason is not the same as no reason**, and collapsing the two would put the old
   * lie back on screen for transcripts a newer daemon produced.
   *
   * A round the session ended with a `stopReason` this build has never heard of is a round that
   * *ended*: it gets no word on the header, because inventing one would be worse, but the renderer
   * must not go back to inferring "failed" from a tool call either. Both halves are asserted, because
   * either alone passes for the wrong reason — `undefined` would satisfy the first and reopen the
   * second. Raised by an independent review pass.
   */
  it("distinguishes a reason it cannot name from no reason at all", () => {
    const outcomeOf = (events: readonly SessionEventMsg[]) => splitRounds(threadOf(events))[0]?.outcome;
    expect(
      outcomeOf([
        evt(1, "user_message", { text: "go" }),
        evt(2, "tool_call", { id: "t1", name: "Bash", input: {} }),
        evt(3, "tool_result", { id: "t1", output: "boom", isError: true }),
        evt(4, "state_update", { state: "idle", stopReason: "_something_later" }),
      ]),
    ).toBe("unknown");
    // No edge at all stays `undefined`, which is what licenses the old inference for an archive that
    // predates lifecycle edges.
    expect(outcomeOf([evt(1, "user_message", { text: "go" }), evt(2, "assistant_text", { text: "ok" })]))
      .toBeUndefined();
    // An idle edge carrying no reason is also nothing to read.
    expect(
      outcomeOf([evt(1, "user_message", { text: "go" }), evt(2, "state_update", { state: "idle" })]),
    ).toBeUndefined();
  });

  /**
   * `_error` is documented as **not necessarily terminal** — a codex turn failure can be followed by
   * a retry — so the last edge in the round has to win rather than the worst one.
   */
  it("lets a round that resumed after an error still end well", () => {
    const rounds = splitRounds(
      threadOf([
        evt(1, "user_message", { text: "go" }),
        evt(2, "state_update", { state: "idle", stopReason: "_error" }),
        evt(3, "state_update", { state: "running" }),
        evt(4, "assistant_text", { text: "recovered" }),
        evt(5, "state_update", { state: "idle", stopReason: "end_turn" }),
      ]),
    );
    expect(rounds[0]?.outcome).toBe("done");
  });

  it("says nothing about a round the transcript carries no lifecycle edge for", () => {
    const rounds = splitRounds(
      threadOf([evt(1, "user_message", { text: "go" }), evt(2, "assistant_text", { text: "done" })]),
    );
    expect(rounds[0]?.outcome).toBeUndefined();
  });

  it("does not treat reasoning as an always-visible aside", () => {
    // `thinking` is work. It was the part most likely to be mis-classified, because it is the one
    // `data-*` type that carries a lot of text and so looks like speech.
    const thread = threadOf([
      evt(1, "user_message", { text: "go" }),
      evt(2, "status", { phase: "thinking", detail: "weighing it up" }),
      evt(3, "assistant_text", { text: "done" }),
    ]);
    const agent = thread.find((m) => m.role === "assistant");
    const plan = planAgentRun(agent?.content ?? [], true);
    expect(plan[0]).toEqual({ kind: "part", index: 0, visibility: "intermediate" });
  });
});

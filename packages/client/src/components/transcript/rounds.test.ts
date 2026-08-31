import { describe, expect, it } from "vitest";
// The library's own conversion, run over our converter's output, so the part shapes these rules are
// tested against are the ones a renderer actually receives. See the last block in this file.
import { unstable_convertExternalMessages as convertExternalMessages } from "@assistant-ui/react";
import type { SessionEventMsg } from "@cadre/protocol";

import { DATA_PART, eventsToMessages, type ConverterMessage } from "./convert.js";
import { dataPartName, planAgentRun, splitRounds, tailOwnerIndex, type RoundMessageLike } from "./rounds.js";

const text = (body: string) => ({ type: "text", text: body });
const tool = (toolName: string, isError?: boolean) => ({ type: "tool-call", toolName, ...(isError === undefined ? {} : { isError }) });
const data = (type: string, payload: unknown = {}) => ({ type, data: payload });

function user(id: string, body: string, span?: { startedAt: string; endedAt: string }): RoundMessageLike {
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

  it("marks a round failed when it carries an error part", () => {
    const rounds = splitRounds([user("u1", "go"), agent("a1", [data(DATA_PART.error, { message: "boom" })])]);
    expect(rounds[0]?.failed).toBe(true);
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
      { kind: "tool-run", indices: [0], tools: ["Bash"] },
      { kind: "part", index: 1, visibility: "tail" },
    ]);
  });
});

describe("planAgentRun", () => {
  it("makes the trailing text the tail and everything before it intermediate", () => {
    expect(planAgentRun([text("thinking out loud"), tool("Bash"), text("the answer")], true)).toEqual([
      { kind: "part", index: 0, visibility: "intermediate" },
      { kind: "tool-run", indices: [1], tools: ["Bash"] },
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
      { kind: "tool-run", indices: [0], tools: ["Bash"] },
      { kind: "part", index: 1, visibility: "tail" },
      { kind: "part", index: 2, visibility: "tail" },
      { kind: "part", index: 3, visibility: "tail" },
    ]);
  });

  it("cuts the run at a tool call, so a paragraph that introduced work stays with it", () => {
    // "Let me check the tests" belongs with the tests, not with the answer that came after them.
    expect(planAgentRun([text("preamble"), tool("Bash"), text("answer a"), text("answer b")], true)).toEqual([
      { kind: "part", index: 0, visibility: "intermediate" },
      { kind: "tool-run", indices: [1], tools: ["Bash"] },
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
      { kind: "tool-run", indices: [1], tools: ["Bash"] },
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
      { kind: "tool-run", indices: [0, 1, 2], tools: ["Bash", "Edit"] },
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
      { kind: "tool-run", indices: [0], tools: ["Bash"] },
      { kind: "part", index: 1, visibility: "intermediate" },
      { kind: "tool-run", indices: [2], tools: ["Edit"] },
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
      { kind: "tool-run", indices: [0, 1], tools: ["Bash", "Read"] },
      { kind: "part", index: 2, visibility: "intermediate" },
      { kind: "tool-run", indices: [3, 4], tools: ["Edit", "Write"] },
    ]);
  });

  it("keeps an error visible whatever the round is doing", () => {
    expect(planAgentRun([tool("Bash"), data(DATA_PART.error, { message: "boom" }), text("done")], true)).toEqual([
      { kind: "tool-run", indices: [0], tools: ["Bash"] },
      { kind: "part", index: 1, visibility: "always" },
      { kind: "part", index: 2, visibility: "tail" },
    ]);
  });

  it("keeps a permission request and its outcome visible", () => {
    const plan = planAgentRun(
      [data(DATA_PART.permissionRequest), data(DATA_PART.approvalResolved), data(DATA_PART.permissionWithdrawn)],
      false,
    );
    expect(plan.every((slot) => slot.kind === "part" && slot.visibility === "always")).toBe(true);
  });

  it("keeps a time divider visible, because it orients the reader rather than reporting work", () => {
    expect(planAgentRun([data(DATA_PART.timeDivider, { at: "2026-08-31T10:00:00.000Z" })], false)).toEqual([
      { kind: "part", index: 0, visibility: "always" },
    ]);
  });

  it("treats reasoning, plans and statuses as work to be folded away", () => {
    const plan = planAgentRun(
      [data(DATA_PART.thinking), data(DATA_PART.plan), data(DATA_PART.status), text("done")],
      true,
    );
    expect(plan.slice(0, 3).every((slot) => slot.kind === "part" && slot.visibility === "intermediate")).toBe(true);
  });

  it("keeps every slot in document order, so an always-visible part breaks a run", () => {
    // Hoisting the error out to keep one group would move it away from the call it followed. Two
    // groups is the truthful shape: the failure happened *between* the two bursts.
    expect(planAgentRun([tool("Bash"), tool("Read"), data(DATA_PART.error), tool("Edit"), tool("Write")], false)).toEqual([
      { kind: "tool-run", indices: [0, 1], tools: ["Bash", "Read"] },
      { kind: "part", index: 2, visibility: "always" },
      { kind: "tool-run", indices: [3, 4], tools: ["Edit", "Write"] },
    ]);
  });

  it("reports every distinct name and leaves the capping to the renderer", () => {
    // The cap is a presentation decision - how many fit on a row - and this module must not make
    // one, or the renderer cannot tell a three-tool run from a capped six-tool one.
    expect(
      planAgentRun([tool("Bash"), tool("Read"), tool("Edit"), tool("Write"), tool("Grep")], false),
    ).toEqual([{ kind: "tool-run", indices: [0, 1, 2, 3, 4], tools: ["Bash", "Read", "Edit", "Write", "Grep"] }]);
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
      { kind: "tool-run", indices: [0, 1], tools: ["Bash", "Edit"] },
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

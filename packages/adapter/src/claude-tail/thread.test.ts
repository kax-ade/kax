import { describe, it, expect } from "vitest";
import { ClaudeThread, type ThreadItem } from "./thread.js";

const uuid = (n: string): string => `00000000-0000-4000-8000-${n.padStart(12, "0")}`;
const line = (rec: Record<string, unknown>): string => JSON.stringify(rec);

/** A `user` record carrying a human turn. */
const human = (id: string, parent: string | null, text: string): string =>
  line({ type: "user", uuid: uuid(id), parentUuid: parent && uuid(parent), isSidechain: false, message: { role: "user", content: text } });

/** One record of an assistant message; `msg` groups the records of one API message. */
const assistant = (id: string, parent: string | null, msg: string, blocks: unknown[]): string =>
  line({ type: "assistant", uuid: uuid(id), parentUuid: parent && uuid(parent), isSidechain: false, message: { id: msg, role: "assistant", content: blocks } });

const toolUse = (id: string, parent: string, msg: string, tool: string): string =>
  assistant(id, parent, msg, [{ type: "tool_use", id: `toolu_${tool}`, name: "Bash", input: {} }]);

/** A subagent turn, as older Claude Code wrote them into the main transcript. */
const sidechain = (id: string, parent: string | null, text: string): string =>
  line({
    type: "user", uuid: uuid(id), parentUuid: parent && uuid(parent), isSidechain: true, agentId: "agent-7",
    message: { role: "user", content: text },
  });

const toolResult = (id: string, parent: string, tool: string): string =>
  line({
    type: "user", uuid: uuid(id), parentUuid: uuid(parent), isSidechain: false,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${tool}`, content: "ok" }] },
  });

/** Push every line as one batch and return what survives, in order. */
function batch(thread: ClaudeThread, lines: string[]): ThreadItem[] {
  for (const l of lines) thread.push(l);
  return thread.flush();
}

/** The surviving lines' uuid suffixes, plus `!phase` for each marker. */
function shape(items: ThreadItem[]): string[] {
  return items.map((item) => {
    if (item.kind === "marker") return `!${item.phase}`;
    const id = (item.record as { uuid?: string } | undefined)?.uuid;
    return id === undefined ? "?" : String(Number(id.slice(-12)));
  });
}

describe("ClaudeThread", () => {
  it("keeps the last of several turns that share a parent and drops the rest", () => {
    // A rewind: the human edited and re-sent one prompt three times.
    const items = batch(new ClaudeThread(), [
      human("1", null, "root"),
      human("2", "1", "draft one"),
      human("3", "1", "draft two"),
      human("4", "1", "final"),
      assistant("5", "4", "msg-a", [{ type: "text", text: "on it" }]),
    ]);
    expect(shape(items)).toEqual(["1", "4", "5"]);
  });

  it("drops the whole abandoned branch, not just the turn that was superseded", () => {
    // The branch was already linked when the fork arrived, so pruning has to
    // reach the replies underneath it rather than only its root.
    const items = batch(new ClaudeThread(), [
      human("1", null, "root"),
      human("2", "1", "draft"),
      assistant("3", "2", "msg-a", [{ type: "text", text: "answering the draft" }]),
      human("4", "1", "final"),
      assistant("5", "4", "msg-b", [{ type: "text", text: "answering the final" }]),
    ]);
    expect(shape(items)).toEqual(["1", "4", "5"]);
  });

  it("keeps every record of one assistant message and every tool result it forks off", () => {
    // Parallel tool calls: one API message written as three chained records, each
    // answered by its own tool_result. Two of those results are siblings of the
    // record that continues the chain, and one lands out of order.
    const items = batch(new ClaudeThread(), [
      human("1", null, "go"),
      assistant("2", "1", "msg-a", [{ type: "text", text: "running three" }]),
      toolUse("3", "2", "msg-a", "aaa"),
      toolUse("4", "3", "msg-a", "bbb"),
      toolResult("5", "4", "bbb"),
      toolResult("6", "3", "aaa"),
      assistant("7", "6", "msg-b", [{ type: "text", text: "done" }]),
    ]);
    expect(shape(items)).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
  });

  it("does not let a tool result delete a turn the human typed while the tool ran", () => {
    // Measured shape: a queued message lands on the tool_use record, and the
    // result arrives after it. A result answers a call; it never branches.
    const items = batch(new ClaudeThread(), [
      human("1", null, "go"),
      toolUse("2", "1", "msg-a", "aaa"),
      human("3", "2", "while you are there, update the docs"),
      toolResult("4", "2", "aaa"),
      assistant("5", "4", "msg-b", [{ type: "text", text: "will do" }]),
    ]);
    expect(shape(items)).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("does not let a turn that interrupts an assistant message delete the rest of it", () => {
    // Measured shape (2 of 250 corpus files): a `user` turn lands on a record in
    // the middle of an assistant message, so it shares a parent with the record
    // holding that message's next tool_use. Only the turn is a branch.
    const items = batch(new ClaudeThread(), [
      human("1", null, "go"),
      assistant("2", "1", "msg-a", [{ type: "text", text: "running two" }]),
      toolUse("3", "2", "msg-a", "aaa"),
      toolUse("4", "3", "msg-a", "bbb"),
      human("5", "3", "[Request interrupted by user]"),
    ]);
    expect(shape(items)).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("does not treat assistant records as separate messages unless it can prove they are", () => {
    // `message.id` is on every assistant record measured, but a format that omits
    // one must not make the chain look like a fork: the cost of being wrong here is
    // a deleted tool call, and the cost of being conservative is nothing.
    const noId = (id: string, parent: string, blocks: unknown[]): string =>
      line({ type: "assistant", uuid: uuid(id), parentUuid: uuid(parent), isSidechain: false, message: { role: "assistant", content: blocks } });
    const items = batch(new ClaudeThread(), [
      human("1", null, "go"),
      assistant("2", "1", "msg-a", [{ type: "text", text: "running one" }]),
      noId("3", "2", [{ type: "tool_use", id: "toolu_aaa", name: "Bash", input: {} }]),
      human("4", "2", "[Request interrupted by user]"),
    ]);
    expect(shape(items)).toEqual(["1", "2", "3", "4"]);
  });

  it("never lets a late system record prune the branch it hangs off", () => {
    // Measured in the real corpus: Claude Code flushes a chain of `system`
    // records long after the turn they annotate, attached to an old ancestor.
    const items = batch(new ClaudeThread(), [
      human("1", null, "go"),
      assistant("2", "1", "msg-a", [{ type: "text", text: "working" }]),
      assistant("3", "2", "msg-a", [{ type: "text", text: "still working" }]),
      line({ type: "system", uuid: uuid("4"), parentUuid: uuid("1"), isSidechain: false, subtype: "hook", content: "hook ran" }),
    ]);
    expect(shape(items)).toEqual(["1", "2", "3", "4"]);
  });

  it("brackets sidechain records instead of folding them into the main thread", () => {
    const items = batch(new ClaudeThread(), [
      human("1", null, "go"),
      sidechain("2", null, "subagent prompt"),
      sidechain("3", "2", "subagent follow-up"),
      human("4", "1", "back to me"),
    ]);
    expect(shape(items)).toEqual(["1", "!subagent_start", "2", "3", "!subagent_end", "4"]);
  });

  it("does not let an inline sidechain turn and the main thread delete each other", () => {
    // Older Claude Code wrote subagent turns into the main transcript, where one
    // can share a parent with the turn the main thread continues on. Read as
    // siblings, whichever is written second erases the other.
    const items = batch(new ClaudeThread(), [
      human("1", null, "go"),
      sidechain("2", "1", "subagent prompt"),
      assistant("3", "1", "msg-a", [{ type: "text", text: "meanwhile, on the main thread" }]),
    ]);
    expect(shape(items).filter((s) => !s.startsWith("!"))).toEqual(["1", "2", "3"]);
  });

  it("emits a record whose parent it never saw", () => {
    // The backfill window opens mid-conversation, so the first records it holds
    // are orphans. Dropping them would blank the screen on attach.
    const items = batch(new ClaudeThread(), [
      human("2", "1", "continues something older"),
      human("3", "2", "and on"),
    ]);
    expect(shape(items)).toEqual(["2", "3"]);
  });

  it("emits a child that arrives before its parent", () => {
    const items = batch(new ClaudeThread(), [human("2", "1", "child first"), human("1", null, "parent second")]);
    expect(shape(items)).toEqual(["2", "1"]);
  });

  it("reports a rewind it can no longer take back, and follows the new branch", () => {
    const thread = new ClaudeThread();
    expect(shape(batch(thread, [human("1", null, "root"), human("2", "1", "draft")]))).toEqual(["1", "2"]);
    // A later batch supersedes a turn already on the wire.
    const items = batch(thread, [human("3", "1", "final"), assistant("4", "3", "msg-a", [{ type: "text", text: "ok" }])]);
    expect(shape(items)).toEqual(["!rewound", "3", "4"]);
  });

  it("still reports the rewind when the branch that superseded it is itself superseded", () => {
    const thread = new ClaudeThread();
    expect(shape(batch(thread, [human("1", null, "root"), human("2", "1", "draft")]))).toEqual(["1", "2"]);
    // Two more edits of the same turn land together: the middle one never reaches
    // the wire, so it cannot be the one that carries the news.
    expect(shape(batch(thread, [human("3", "1", "second"), human("4", "1", "final")]))).toEqual(["!rewound", "4"]);
  });

  it("counts a rewind that swallows an unreported rewind underneath it", () => {
    const thread = new ClaudeThread();
    batch(thread, [human("1", null, "root"), human("2", "1", "turn"), human("3", "2", "reply")]);
    // Two forks in one batch: the inner one supersedes a shown record but is
    // itself pruned by the outer one before it can say so.
    const items = batch(thread, [human("4", "2", "inner"), human("5", "1", "outer")]);
    expect(shape(items)).toEqual(["!rewound", "5"]);
    const marker = items[0] as { detail: string };
    expect(marker.detail).toContain("2 records");
  });

  it("drops what arrives on a branch that was already superseded", () => {
    const thread = new ClaudeThread();
    batch(thread, [human("1", null, "root"), human("2", "1", "draft"), human("3", "1", "final")]);
    const items = batch(thread, [assistant("4", "2", "msg-a", [{ type: "text", text: "reply to the dead branch" }])]);
    expect(shape(items)).toEqual([]);
  });

  it("does not let a repeated uuid delete the record that carries it", () => {
    // Read as a fork of itself, the second copy prunes the node both share and the
    // turn disappears from the mirror entirely.
    const thread = new ClaudeThread();
    const items = batch(thread, [human("1", null, "go"), human("2", "1", "turn"), human("2", "1", "turn")]);
    expect(shape(items)).toEqual(["1", "2", "2"]);
    expect(thread.size).toBe(2);
  });

  it("passes bookkeeping records through in place", () => {
    const items = batch(new ClaudeThread(), [
      line({ type: "mode", mode: "normal" }),
      human("1", null, "go"),
      "{ not json",
    ]);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ kind: "record" });
    expect(items[2]).toMatchObject({ kind: "record", line: "{ not json" });
  });

  it("stops tracking beyond maxNodes rather than growing without bound", () => {
    const thread = new ClaudeThread({ maxNodes: 4 });
    for (let i = 0; i < 20; i++) batch(thread, [human(String(i + 1), i === 0 ? null : String(i), `turn ${i}`)]);
    expect(thread.size).toBeLessThanOrEqual(4);
  });
});

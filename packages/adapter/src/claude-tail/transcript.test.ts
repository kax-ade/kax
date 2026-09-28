import { describe, expect, it } from "vitest";
import { normalizeClaudeTranscript } from "./transcript.js";

const uuid = (n: string): string => `00000000-0000-4000-8000-${n.padStart(12, "0")}`;
const line = (rec: Record<string, unknown>): string => JSON.stringify(rec);

const human = (id: string, parent: string | null, text: string): string =>
  line({ type: "user", uuid: uuid(id), parentUuid: parent && uuid(parent), isSidechain: false, message: { role: "user", content: text } });

const assistant = (id: string, parent: string, msg: string, text: string): string =>
  line({
    type: "assistant",
    uuid: uuid(id),
    parentUuid: uuid(parent),
    isSidechain: false,
    message: { id: msg, role: "assistant", content: [{ type: "text", text }] },
  });

/** How a transcript opens: a hook attachment, which the first real turn hangs off. */
const root = line({ type: "attachment", uuid: uuid("a1"), parentUuid: null, isSidechain: false, attachment: { type: "hook_success" } });

const silent = { onUnknown: () => {} };

/**
 * The whole-file entry point (#197). Its reason to exist is that the two halves it composes are
 * each wrong alone: the normalizer without the reconstruction renders abandoned drafts, and the
 * reconstruction without the normalizer produces lines rather than events.
 */
describe("normalizeClaudeTranscript", () => {
  it("renders the surviving thread of a rewound conversation, not both branches", () => {
    const jsonl = [
      root,
      human("u1", "a1", "draft one"),
      human("u2", "a1", "final"),
      assistant("s1", "u2", "m1", "on it"),
    ].join("\n");

    // The drafts are `user` records identical in shape to the prompt that survived; only the
    // shared `parentUuid` says which one the human abandoned.
    expect(normalizeClaudeTranscript(jsonl, silent)).toEqual([
      { kind: "user_message", data: { text: "final" } },
      { kind: "assistant_text", data: { text: "on it" } },
    ]);
  });

  it("resolves the whole file as one batch, so a rewind needs no `rewound` marker", () => {
    // Three drafts before the real prompt. A live tail has to announce a rewind it already put on
    // the wire; a reader holding the finished file never shows the loser at all.
    const jsonl = [
      root,
      human("u1", "a1", "draft one"),
      human("u2", "a1", "draft two"),
      human("u3", "a1", "draft three"),
      human("u4", "a1", "final"),
    ].join("\n");

    expect(normalizeClaudeTranscript(jsonl, silent)).toEqual([{ kind: "user_message", data: { text: "final" } }]);
  });

  it("brackets a subagent lane so its turns are never read as the human's", () => {
    const subagent = line({
      type: "user",
      uuid: uuid("g1"),
      parentUuid: null,
      isSidechain: true,
      agentId: "agent-7",
      message: { role: "user", content: "go research" },
    });
    const jsonl = [root, human("u2", "a1", "final"), assistant("s1", "u2", "m1", "on it"), subagent, assistant("s2", "s1", "m2", "done")]
      .join("\n");

    expect(normalizeClaudeTranscript(jsonl, silent)).toEqual([
      { kind: "user_message", data: { text: "final" } },
      { kind: "assistant_text", data: { text: "on it" } },
      { kind: "status", data: { phase: "subagent_start", detail: "agent-7" } },
      { kind: "user_message", data: { text: "go research" } },
      { kind: "status", data: { phase: "subagent_end", detail: "agent-7" } },
      { kind: "assistant_text", data: { text: "done" } },
    ]);
  });

  /**
   * A subagent's own file (`<session>/subagents/agent-<id>.jsonl`, #1035), shaped like the real ones:
   * every record `isSidechain` with the same `agentId`, the brief as a bare-string user turn, then
   * the child's tool call, its result, and the final answer. Opened in its own tab it must read as
   * that subagent's conversation - the brief as the prompt, no lane markers, nothing dropped.
   */
  it("reads a subagent's own sidechain file as its conversation: brief, tool calls, result", () => {
    const side = (rec: Record<string, unknown>) => line({ isSidechain: true, agentId: "a3345f1a08bda99d0", ...rec });
    const jsonl = [
      side({ type: "user", uuid: uuid("s1"), parentUuid: null, message: { role: "user", content: "Map every grammar rule in the parser." } }),
      side({
        type: "assistant", uuid: uuid("s2"), parentUuid: uuid("s1"),
        message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "toolu_r1", name: "Read", input: { file_path: "/repo/src/parser.ts" } }] },
      }),
      side({
        type: "user", uuid: uuid("s3"), parentUuid: uuid("s2"),
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_r1", content: "export const rules = 14;" }] },
      }),
      side({ type: "assistant", uuid: uuid("s4"), parentUuid: uuid("s3"), message: { id: "m2", role: "assistant", content: [{ type: "text", text: "Mapped 14 rules." }] } }),
    ].join("\n");

    const events = normalizeClaudeTranscript(jsonl, silent);
    expect(events.map((event) => event.kind)).toEqual(["user_message", "tool_call", "tool_result", "assistant_text"]);
    expect(events[0]!.data).toEqual({ text: "Map every grammar rule in the parser." });
    expect(events[1]!.data).toMatchObject({ toolCallId: "toolu_r1", name: "Read", input: { file_path: "/repo/src/parser.ts" } });
    expect(events[2]!.data).toMatchObject({ toolCallId: "toolu_r1" });
    expect(events[3]!.data).toEqual({ text: "Mapped 14 rules." });
  });

  it("tolerates a trailing newline, CRLF and a torn final line", () => {
    const seen: string[] = [];
    const events = normalizeClaudeTranscript(`${root}\r\n${human("u2", "a1", "final")}\r\n{"type":"assis`, {
      onUnknown: (t) => seen.push(t),
    });

    expect(events).toEqual([{ kind: "user_message", data: { text: "final" } }]);
    expect(seen).toEqual(["<unparseable>"]);
    expect(normalizeClaudeTranscript(`${human("u2", null, "final")}\n`, silent)).toEqual([
      { kind: "user_message", data: { text: "final" } },
    ]);
    expect(normalizeClaudeTranscript("", silent)).toEqual([]);
  });

  it("skips a whitespace-only line, which is what the guard always claimed to do", () => {
    const seen: string[] = [];
    // The guard was `line.length > 0`, and `"  ".length > 0` - so a line of spaces or a stray tab
    // reached the normalizer and reported a diagnostic-only `<unparseable>` despite the comment
    // above it calling blank lines skipped (#224).
    const events = normalizeClaudeTranscript(`${root}\n   \n${human("u2", "a1", "final")}\n\t\n`, {
      onUnknown: (t) => seen.push(t),
    });

    expect(events).toEqual([{ kind: "user_message", data: { text: "final" } }]);
    expect(seen).toEqual([]);
  });
});

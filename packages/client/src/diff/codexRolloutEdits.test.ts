import type { SessionEventMsg } from "@cadre/protocol";
import { normalizeCodexRollout } from "@cadre/adapter/normalize";
import { describe, expect, it } from "vitest";
import { sessionEdits } from "./fileEdits.js";

/**
 * **A current Codex rollout, through the archive normalizer, into the round's "Edited" card.**
 *
 * The lines below are trimmed from a real CLI 0.162.1 rollout. The edit is made inside a code-mode
 * `exec` cell, so the only call the rollout writes is `exec` — the diff lives in the `FileChange`
 * item after it. Before `codex-tail/items.ts` this produced no edit at all: the row read "Used exec",
 * and `sessionEdits` found nothing for the turn summary, the Review panel or the session summary.
 *
 * Kept beside `fileEdits.test.ts` rather than in it because it crosses a package: it is the one test
 * that holds the normalizer and the diff model to the same shape, which neither can check alone.
 */
const ROLLOUT = [
  { type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: "rename two" }] } } },
  {
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      call_id: "call_794f",
      name: "exec",
      input: 'text(await tools.apply_patch("*** Begin Patch\\n*** Update File: /p/a.txt\\n@@\\n one\\n-two\\n+TWO\\n*** Add File: /p/b.txt\\n+hello\\n*** End Patch"))',
    },
  },
  {
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: {
        type: "FileChange",
        id: "exec-aac6",
        status: "completed",
        changes: {
          "/p/a.txt": { type: "update", unified_diff: "@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n", move_path: null },
          "/p/b.txt": { type: "add", content: "hello\n" },
        },
        stdout: "Success. Updated the following files:\nM /p/a.txt\nA /p/b.txt\n",
        stderr: "",
      },
    },
  },
  {
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: "call_794f",
      output: [{ type: "input_text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }],
    },
  },
];

function events(): SessionEventMsg[] {
  let seq = 0;
  return ROLLOUT.flatMap((line) =>
    normalizeCodexRollout(JSON.stringify(line)).map(
      (event) =>
        ({ type: "session.event", sessionId: "s1", seq: seq++, ts: "2026-10-13T00:00:00.000Z", event }) as SessionEventMsg,
    ),
  );
}

describe("a Codex rollout's edits reach the diff model", () => {
  it("gives the round an edit card with both files and their line counts", () => {
    const { turns, byToolCall } = sessionEdits(events());
    expect(turns).toHaveLength(1);
    const [turn] = turns;
    expect(turn!.prompt).toBe("rename two");
    expect(turn!.files.map((file) => [file.path, file.change, file.added, file.removed])).toEqual([
      ["/p/a.txt", "modified", 1, 1],
      ["/p/b.txt", "added", 1, 0],
    ]);
    // Positioned hunks, from the vendor's own unified diff: the row can show line numbers.
    const [edit] = byToolCall.get("exec-aac6")!;
    expect(edit!.status).toBe("applied");
    expect(edit!.hunks[0]!.positioned).toBe(true);
    expect(edit!.hunks[0]!.lines.find((line) => line.kind === "add")).toMatchObject({ text: "TWO", newNo: 2 });
  });
});

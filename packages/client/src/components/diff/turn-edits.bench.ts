import { bench, describe, expect } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { editsOfRoundEvents } from "./useSessionEdits.js";

const ts = "2026-10-01T10:00:00.000Z";
const event = (seq: number, kind: SessionEventMsg["event"]["kind"], data: object): SessionEventMsg =>
  ({ type: "session.event", sessionId: "s", seq, ts, event: { kind, data } });

const turns = 12;
const history = Array.from({ length: turns }, (_, turn) => {
  const seq = turn * 100;
  const toolCallId = `edit-${turn}`;
  const lines = Array.from({ length: 80 }, (_, line) => `const item${line} = ${line};`);
  return [
    event(seq, "user_message", { text: `Round ${turn}` }),
    event(seq + 1, "tool_call", { toolCallId, name: "Edit",
      input: { file_path: `/repo/${turn}.ts`, old_string: lines.join("\n"), new_string: lines.slice(8).join("\n") } }),
    event(seq + 2, "tool_result", { toolCallId, output: "done" }),
  ];
}).flat();
const live = [event(10_000, "assistant_text", { text: "Done." })];
const liveWithEdit = [
  event(10_000, "user_message", { text: "Streaming round" }),
  event(10_001, "tool_call", { toolCallId: "live-edit", name: "Edit",
    input: { file_path: "/repo/live.ts", old_string: "const a = 1;\n", new_string: "const a = 2;\n" } }),
  event(10_002, "tool_result", { toolCallId: "live-edit", output: "done" }),
];
const streamingChunks = Array.from({ length: turns }, (_, i) => [
  ...liveWithEdit,
  ...Array.from({ length: i + 1 }, (_, k) => event(10_100 + k, "assistant_text", { text: `chunk ${k}` })),
]);
const freshCopies = () => Array.from({ length: turns }, () => history.slice());

describe("derive edits for 12 mounted turn cards", () => {
  expect(editsOfRoundEvents(history, live).turns.filter((turn) => turn.files.length > 0)).toHaveLength(turns);

  bench("one shared calculation per snapshot", () => {
    const snapshots = freshCopies();
    for (const _ of snapshots) editsOfRoundEvents(snapshots[0]!, live);
  });

  bench("12 streaming text appends after a live edit (prefix cache hit)", () => {
    const snapshot = history.slice();
    editsOfRoundEvents(snapshot, liveWithEdit);
    for (const nextLive of streamingChunks) editsOfRoundEvents(snapshot, nextLive);
  });

  bench("force a cache miss per card", () => {
    // Distinct array identities force a miss for each call with the same input content.
    for (const snapshot of freshCopies()) editsOfRoundEvents(snapshot, live);
  });
});

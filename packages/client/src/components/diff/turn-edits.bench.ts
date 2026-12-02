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
const freshCopies = () => Array.from({ length: turns }, () => history.slice());

describe("derive edits for 12 mounted turn cards", () => {
  expect(editsOfRoundEvents(history, live).turns.filter((turn) => turn.files.length > 0)).toHaveLength(turns);

  bench("one shared calculation per snapshot", () => {
    const snapshots = freshCopies();
    for (const _ of snapshots) editsOfRoundEvents(snapshots[0]!, live);
  });

  bench("force a cache miss per card", () => {
    // Distinct array identities force a miss for each call with the same input content.
    for (const snapshot of freshCopies()) editsOfRoundEvents(snapshot, live);
  });
});

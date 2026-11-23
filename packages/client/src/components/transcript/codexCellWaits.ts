import type { SessionEventMsg } from "@cadre/protocol";

/** Codex may yield a JavaScript cell, then return its output through a separate host wait. */
export function foldCodexCellWaits(events: readonly SessionEventMsg[]) {
  const calls = new Map<string, { index: number; cell?: string }>();
  const cells = new Map<string, { index: number; output: string; elapsedSeconds: number }>();
  const hidden = new Set<number>();
  const outputs = new Map<number, string>();
  const settledAt = new Map<number, number>();
  for (const [index, { event }] of events.entries()) {
    if (event.kind === "user_message") {
      calls.clear();
      cells.clear();
    }
    if (event.kind !== "tool_call" && event.kind !== "tool_result") continue;
    const data = event.data as { toolCallId?: unknown; name?: unknown; input?: { cell_id?: unknown }; output?: unknown; isError?: unknown; attachments?: unknown } | undefined;
    const id = data?.toolCallId;
    if (!data || typeof id !== "string") continue;
    if (event.kind === "tool_call") {
      calls.delete(id);
      if (data.name === "exec" || data.name === "functions.exec") calls.set(id, { index });
      if (data.name === "wait" || data.name === "functions.wait") {
        const cell = data.input?.cell_id;
        if (typeof cell === "string" && cells.has(cell)) calls.set(id, { index, cell });
      }
      continue;
    }
    const call = calls.get(id);
    calls.delete(id);
    if (!call || data.isError === true || data.attachments !== undefined || typeof data.output !== "string") continue;
    const header = /^(?:Script running with cell ID (\S+)|Script completed)\r?\nWall time:? *([\d.]+) seconds\r?\nOutput:\r?\n/u.exec(data.output);
    if (!header) continue;
    const running = header[1];
    const elapsedSeconds = Number(header[2]);
    if (!Number.isFinite(elapsedSeconds)) continue;
    const output = data.output.slice(header[0].length);
    if (call.cell === undefined) {
      if (running) cells.set(running, { index, output, elapsedSeconds });
      continue;
    }
    const cell = cells.get(call.cell);
    if (!cell || (running && running !== call.cell)) continue;
    hidden.add(call.index);
    cell.output += (cell.output && output ? "\n" : "") + output;
    cell.elapsedSeconds += elapsedSeconds;
    const status = running ? `Script running with cell ID ${running}` : "Script completed";
    outputs.set(cell.index, `${status}\nWall time: ${cell.elapsedSeconds.toFixed(3)} seconds\nOutput:\n${cell.output}`);
    settledAt.set(cell.index, index);
    if (!running) cells.delete(call.cell);
  }
  return { hidden, outputs, settledAt };
}

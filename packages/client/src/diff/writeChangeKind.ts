import type { DiffLine } from "./lineDiff.js";

interface DiffHunk {
  lines: DiffLine[];
  positioned: true;
  oldStart: number;
  oldLines?: number;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** Match the Write diff's change kind without constructing a whole-file diff for a summary. */
export function writeChangeKind(input: unknown, result?: Record<string, unknown>): "added" | "modified" {
  const fields = record(input);
  if (isBinary(text(fields?.["content"]) ?? text(fields?.["Content"]) ?? text(fields?.["CodeContent"]) ?? "")) return "added";
  if (fields?.["Append"] === true) return "modified";
  const output = text(result?.["output"]) ?? "";
  return structuredPatch(result?.["patch"]) !== undefined || (/updated/i.test(output) && !/created/i.test(output)) ? "modified" : "added";
}

export function structuredPatch(value: unknown): DiffHunk[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const hunks: DiffHunk[] = [];
  for (const raw of value) {
    const h = record(raw);
    const lines = h?.["lines"];
    const oldStart = h?.["oldStart"];
    const newStart = h?.["newStart"];
    if (!h || !Array.isArray(lines) || typeof oldStart !== "number" || typeof newStart !== "number") return undefined;
    const oldLines = typeof h["oldLines"] === "number" ? h["oldLines"] : undefined;
    hunks.push({
      lines: numberHunk(lines.filter((l): l is string => typeof l === "string"), oldStart, newStart),
      positioned: true,
      oldStart,
      ...(oldLines !== undefined ? { oldLines } : {}),
    });
  }
  return hunks;
}

/** Number the ` `/`-`/`+` lines of one unified-diff hunk from its header's starts. */
export function numberHunk(lines: readonly string[], oldStart: number, newStart: number): DiffLine[] {
  const out: DiffLine[] = [];
  let oldNo = oldStart;
  let newNo = newStart;
  for (const line of lines) {
    const mark = line[0];
    const body = line.slice(1);
    if (mark === "-") out.push({ kind: "del", text: body, oldNo: oldNo++ });
    else if (mark === "+") out.push({ kind: "add", text: body, newNo: newNo++ });
    else if (mark === " " || line === "") out.push({ kind: "context", text: body, oldNo: oldNo++, newNo: newNo++ });
    // `\ No newline at end of file`, and anything else, is not a line of the file.
  }
  return out;
}

export function isBinary(content: string): boolean {
  return content.includes("\u0000");
}

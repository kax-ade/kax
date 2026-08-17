import { basename } from "node:path";
import type { Vendor } from "@cadre/protocol";
import { firstLine } from "../internal/firstLine.js";

export interface MirrorLocation {
  vendor: Vendor;
  sessionId: string;
  resumeId: string;
  cwd: string;
}

/** Derive mirror metadata from a Claude transcript file path. sessionId is the
 * filename stem (also the --resume id); cwd is read from the first JSON line. */
export async function locateClaude(path: string): Promise<MirrorLocation | null> {
  const sessionId = basename(path).replace(/\.jsonl$/, "");
  const first = await firstLine(path);
  if (!first) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(first);
  } catch {
    return null;
  }
  // `JSON.parse` succeeds on `null`, `3` and `"x"`. Field access on those either throws or is
  // meaningless, and a throw here would reject the whole sweep, not just this file.
  if (typeof parsed !== "object" || parsed === null) return null;
  const rec = parsed as { cwd?: unknown; isSidechain?: unknown };
  // Claude Code 2.1.x writes Task-tool subagent transcripts to
  // `<session>/subagents/agent-*.jsonl`, every record flagged `isSidechain` (see thread.ts).
  // They carry a cwd, so the check below would happily adopt them — and they are not
  // sessions: `claude --resume` never offers one, and the id this derives from the filename
  // stem ("agent-…") is not an id it accepts, so a take-over of one could not succeed.
  if (rec.isSidechain === true) return null;
  const cwd = rec.cwd;
  if (typeof cwd !== "string" || cwd.length === 0) return null;
  return { vendor: "claude", sessionId, resumeId: sessionId, cwd };
}


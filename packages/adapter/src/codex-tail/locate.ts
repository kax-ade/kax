import { basename } from "node:path";
import type { MirrorLocation } from "../claude-tail/locate.js";
import { firstLine } from "../internal/firstLine.js";

const ULID_RE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** Derive mirror metadata from a Codex rollout path. The trailing UUID in the
 * filename is the session/thread id (== session_meta.payload.id == resume id);
 * cwd comes from the session_meta first line. */
export async function locateCodex(path: string): Promise<MirrorLocation | null> {
  const m = ULID_RE.exec(basename(path));
  if (!m) return null;
  const sessionId = m[1];
  const first = await firstLine(path);
  if (!first) return null;
  let rec: { type?: unknown; payload?: { cwd?: unknown } };
  try {
    rec = JSON.parse(first);
  } catch {
    return null;
  }
  if (rec.type !== "session_meta") return null;
  const cwd = rec.payload?.cwd;
  if (typeof cwd !== "string" || cwd.length === 0) return null;
  return { vendor: "codex", sessionId, resumeId: sessionId, cwd };
}


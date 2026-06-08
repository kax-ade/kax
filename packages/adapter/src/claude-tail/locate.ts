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
  let cwd: unknown;
  try {
    cwd = (JSON.parse(first) as { cwd?: unknown }).cwd;
  } catch {
    return null;
  }
  if (typeof cwd !== "string" || cwd.length === 0) return null;
  return { vendor: "claude", sessionId, resumeId: sessionId, cwd };
}


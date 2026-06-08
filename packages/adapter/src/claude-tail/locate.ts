import { open } from "node:fs/promises";
import { basename } from "node:path";
import type { Vendor } from "@cadre/protocol";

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

async function firstLine(path: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead === 0) return null;
    const text = buf.toString("utf8", 0, bytesRead);
    const nl = text.indexOf("\n");
    const line = (nl === -1 ? text : text.slice(0, nl)).trim();
    return line.length > 0 ? line : null;
  } finally {
    await handle.close();
  }
}

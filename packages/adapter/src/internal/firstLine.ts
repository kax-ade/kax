import { open } from "node:fs/promises";

/** Read the first newline-delimited line of a file (bounded to 64KiB), or null
 * if the file is missing/empty. The handle is always closed. */
export async function firstLine(path: string): Promise<string | null> {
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
